import {
  FlamingoError,
  type AtomicOp,
  type Person,
  type SiteRefMarker,
  type UserMarker,
  type FullTextSearch,
  type LiveQueryOverflowReason,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
  type RefOnDelete,
  type VectorSearch,
} from "@flamingo/protocol";

export interface StandardSchemaLike<TOutput = unknown> {
  readonly "~standard"?: {
    readonly validate: (value: unknown) => { value: TOutput } | { issues: readonly { message: string }[] };
  };
  parse?: (value: unknown) => TOutput;
}

export const op = {
  inc: (n: number): AtomicOp => ({ $inc: n }),
  addUnique: (values: unknown[]): AtomicOp => ({ $addUnique: values }),
  remove: (values: unknown[]): AtomicOp => ({ $remove: values }),
  unset: (): AtomicOp => ({ $unset: true }),
  serverTimestamp: (): AtomicOp => ({ $serverTimestamp: true }),
  identity: (): AtomicOp => ({ $identity: true }),
};

export function ref(path: string, options?: { onDelete?: RefOnDelete }) {
  return options?.onDelete ? { $ref: path, $onDelete: options.onDelete } : { $ref: path };
}

export function siteRef(siteId: string, pathOrOptions?: string | { path?: string }): SiteRefMarker {
  const path = typeof pathOrOptions === "string" ? pathOrOptions : pathOrOptions?.path;
  return path ? { $siteRef: siteId, path } : { $siteRef: siteId };
}

/**
 * A person as a value of a record: an assignee, an author. Takes a user ID, `"caller"` for whoever
 * writes it, or anyone Flamingo gives you: `site.viewer`, someone out of `db.people()`, another record's `$user`.
 */
export function userRef(user: string | Person | UserMarker | { uid: string; name: string | null }): UserMarker {
  if (typeof user === "string") return { $user: user };
  const id = "$user" in user ? user.$user : "uid" in user ? user.uid : user.id;
  // The server names them itself: this name is what your own page shows until it has.
  return user.name ? { $user: id, name: user.name } : { $user: id };
}

export function ts(date: Date | string) {
  return { $ts: typeof date === "string" ? date : date.toISOString() };
}

export interface SubscribeOverflowInfo {
  subId: string;
  seq: number;
  skipped: number;
  reason: LiveQueryOverflowReason;
  message: string;
  resyncRequired: true;
}

export interface SubscribeCallbacks<TData extends object = Record<string, unknown>> {
  onSnapshot?: (records: RecordEnvelope<TData>[], seq: number, meta?: { truncated?: boolean }) => void;
  onCreate?: (record: RecordEnvelope<TData>, seq: number) => void;
  onUpdate?: (record: RecordEnvelope<TData>, previous: RecordEnvelope<TData> | undefined, seq: number) => void;
  onDelete?: (record: RecordEnvelope<TData>, seq: number) => void;
  onEnter?: (record: RecordEnvelope<TData>, seq: number) => void;
  onLeave?: (record: RecordEnvelope<TData>, previous: RecordEnvelope<TData> | undefined, seq: number) => void;
  onOverflow?: (info: SubscribeOverflowInfo) => void;
  onError?: (err: FlamingoError) => void;
}

export interface QueryOptions {
  where?: QueryWhere;
  search?: FullTextSearch;
  vector?: VectorSearch;
  orderBy?: OrderByClause[];
  limit?: number;
  cursor?: string | null;
  select?: string[];
  explain?: boolean;
}

export interface SubscribeOptions {
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  includeInitial?: boolean;
  afterSeq?: number;
  maxEventsPerSecond?: number;
}

export function validateWithSchema<T>(schema: StandardSchemaLike<T> | undefined, data: unknown): T {
  if (!schema) return data as T;
  if (schema["~standard"]) {
    const res = schema["~standard"].validate(data);
    if ("issues" in res) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Client schema validation failed: ${res.issues.map((i) => i.message).join("; ")}`,
      );
    }
    return res.value;
  }
  if (typeof schema.parse === "function") {
    return schema.parse(data);
  }
  return data as T;
}
