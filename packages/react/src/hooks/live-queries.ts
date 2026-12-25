import { toFlamingoError, type FlamingoClient, type FlamingoError, type LiveQuery, type LiveQueryOptions, type LiveQueryState } from "@flamingo/client";
import { authorError } from "../author-error.ts";
import { contentKey } from "./content-key.ts";
import type { Openable } from "./use-opened.ts";

/** A record: its `data`, and what Flamingo knows of it, such as `id`, `path` and `updatedAt`. */
export type LiveRecord<T> = Omit<LiveQueryState["records"][number], "data"> & { data: T };

export interface LiveOptions extends LiveQueryOptions {
  /**
   * `collection` (the default): the records directly in it. `group`: those of every collection with
   * this name, wherever it is nested. `tree`: a record or collection, and all that is nested below it.
   */
  scope?: "collection" | "group" | "tree";
}

export interface LiveSource extends LiveOptions {
  collection: string;
}

export interface LiveResult<T> extends Omit<LiveQueryState, "records" | "byId" | "byPath"> {
  readonly records: readonly LiveRecord<T>[];
  readonly byId: ReadonlyMap<string, LiveRecord<T>>;
  readonly byPath: ReadonlyMap<string, LiveRecord<T>>;
  /** True until the first answer: only when it is false does an empty `records` mean there are none. */
  readonly loading: boolean;
  /** Ask the server for everything again, for a "Retry" button after an error. */
  resync(): void;
}

type Snapshot = LiveQueryState;

/** Before a query is open. */
const CONNECTING: Snapshot = {
  status: "connecting",
  records: [],
  byId: new Map(),
  byPath: new Map(),
  seq: 0,
  truncated: false,
  fromCache: false,
  hasPending: false,
  error: null,
};

/** The queries of one `useLive()` or `useLiveAll()`, followed as one. */
export class LiveQueries implements Openable<LiveResult<Record<string, unknown>>> {
  readonly key: string;
  readonly #db: FlamingoClient;
  readonly #sources: readonly LiveSource[];
  readonly #listeners = new Set<() => void>();
  /** What each query shows until its first answer. */
  readonly #before: readonly Snapshot[];
  #queries: LiveQuery[] = [];
  #result: LiveResult<Record<string, unknown>>;

  /** `previous` are the queries these take the place of. */
  constructor(db: FlamingoClient, sources: readonly LiveSource[], previous?: LiveQueries) {
    this.key = contentKey(sources);
    this.#db = db;
    this.#sources = sources;
    this.#before = sources.map((source) => (previous && previous.#shownFor(source)) ?? CONNECTING);
    this.#result = this.#merge(this.#before);
  }

  get = () => this.#result;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  open(): () => void {
    const queries: LiveQuery[] = [];
    // The client shares queries that are the same, so closing a moment later keeps the subscription of
    // one that a re-render opens again.
    const close = () => queueMicrotask(() => queries.forEach((query) => query.close()));
    try {
      for (const source of this.#sources) queries.push(openQuery(this.#db, source));
    } catch (error) {
      // Options that no query can have.
      close();
      this.#show([{ ...CONNECTING, status: "error", error: toFlamingoError(error) }]);
      return () => {};
    }
    this.#queries = queries;
    const show = () => this.#show(queries.map((query, i) => orBefore(query.getSnapshot(), this.#before[i]!)));
    const stops = queries.map((query) => query.subscribe(show));
    show();
    return () => {
      stops.forEach((stop) => stop());
      close();
    };
  }

  #show(snapshots: readonly Snapshot[]): void {
    const { error: known } = this.#result;
    this.#result = this.#merge(snapshots);
    const { error } = this.#result;
    if (error && error !== known) this.#report(error);
    for (const listener of [...this.#listeners]) listener();
  }

  /** To the page's console, and so to the site's logs: an app that does not show `error` looks empty. */
  #report({ message, hint }: FlamingoError): void {
    const names = this.#sources.map(({ collection }) => `"${collection}"`).join(", ");
    console.error(`[flamingo] The live query of ${names} failed: ${message}${hint ? ` ${hint}` : ""}`);
  }

  #merge(snapshots: readonly Snapshot[]): LiveResult<Record<string, unknown>> {
    const loading = snapshots.some(isUnanswered);
    return { ...combine(snapshots), loading, resync: this.#resync };
  }

  #resync = () => this.#queries.forEach((query) => query.resync());

  /** What is on the page for a query like `source` but for its limit: "Show more" adds to it, and does not empty the page. */
  #shownFor(source: LiveSource): Snapshot | undefined {
    const key = keyButLimit(source);
    const index = this.#sources.findIndex((other) => keyButLimit(other) === key);
    const query = this.#queries[index];
    return query && orBefore(query.getSnapshot(), this.#before[index]!);
  }
}

function openQuery(db: FlamingoClient, { collection, scope = "collection", ...options }: LiveSource): LiveQuery {
  if (typeof collection !== "string" || !collection) {
    throw authorError(`A live query needs the path of a collection, such as "tasks", and got ${JSON.stringify(collection) ?? "undefined"}. Pass null to useLive() to wait until there is one.`);
  }
  if (scope === "group") return db.collectionGroup(collection).live(options);
  if (scope === "tree") return db.liveTree(collection, options);
  return db.collection(collection).live(options);
}

const keyButLimit = ({ limit: _limit, ...source }: LiveSource) => contentKey(source);

/** Whether the server, or the cache of an earlier visit, has said nothing yet. */
const isUnanswered = ({ status, seq }: Snapshot) => seq === 0 && (status === "connecting" || status === "reconnecting");

const orBefore = (snapshot: Snapshot, before: Snapshot) => (isUnanswered(snapshot) ? before : snapshot);

/** Several snapshots as one: their records together, and the least ready of their states. */
function combine(snapshots: readonly Snapshot[]): Snapshot {
  if (snapshots.length === 1) return snapshots[0]!;
  const failed = snapshots.find((snapshot) => snapshot.error);
  const waiting = snapshots.find((snapshot) => snapshot.status !== "live");
  // No query at all follows nothing, and is not waiting either.
  const status = failed ? "error" : (waiting?.status ?? (snapshots.length ? "live" : "closed"));
  return {
    status,
    records: snapshots.flatMap((snapshot) => snapshot.records),
    byId: new Map(snapshots.flatMap((snapshot) => [...snapshot.byId])),
    byPath: new Map(snapshots.flatMap((snapshot) => [...snapshot.byPath])),
    seq: Math.max(0, ...snapshots.map((snapshot) => snapshot.seq)),
    truncated: snapshots.some((snapshot) => snapshot.truncated),
    fromCache: snapshots.some((snapshot) => snapshot.fromCache),
    hasPending: snapshots.some((snapshot) => snapshot.hasPending),
    error: failed?.error ?? null,
  };
}
