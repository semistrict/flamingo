import {
  FlamingoError,
  type AssetTextEdit,
  type BatchOperation,
  type SiteRpcApi,
  type EditRecordAssetResult,
  type IdentityValue,
  type Person,
  type QueryResponse,
  type ReadRecordAssetResult,
} from "@flamingo/protocol";
import { envOf, type FlamingoEnv } from "./env.ts";
import type { LiveQuery, LiveQueryOptions } from "./live.ts";
import { MutationLedger } from "./mutations.ts";
import { createPresenceRoom, type PresenceRoom, type PresenceRoomOptions } from "./presence.ts";
import {
  HttpTransport,
  normalizeRpcError,
  type FlamingoClientConfig,
  type FlamingoTransport,
  type RpcHandles,
} from "./transport.ts";
import { Asset, AssetUpload, editRecordAsset, readRecordAssetText } from "./client/assets.ts";
import {
  createCollectionGroupHandle,
  createCollectionHandle,
  queryTreeRecords,
  runBatch,
  type CollectionDeps,
} from "./client/collection.ts";
import { createAdminNamespace, createOrgNamespace } from "./client/namespaces.ts";
import {
  acquireLiveQuery,
  subscribeLiveQuery,
  type LastSnapshotEntry,
  type SharedLiveEntry,
} from "./client/subscriptions.ts";
import {
  siteRef,
  userRef,
  op,
  ref,
  ts,
  type QueryOptions,
  type StandardSchemaLike,
  type SubscribeCallbacks,
  type SubscribeOptions,
  type SubscribeOverflowInfo,
} from "./client/types.ts";

/**
 * Universal TypeScript client for one Flamingo database. Network access goes through a
 * {@link FlamingoTransport}: `createClient()` uses HTTP (Cap'n Web RPC, binary uploads, live
 * query WebSockets); `createSiteClient()` uses a hosted page's bridge to its shell.
 */
export class FlamingoClient {
  private readonly transport: FlamingoTransport;
  private readonly ledger = new MutationLedger();
  private readonly sharedLives = new Map<string, SharedLiveEntry>();
  private readonly lastSnapshots = new Map<string, LastSnapshotEntry>();
  private readonly collectionDeps: CollectionDeps;
  readonly org: ReturnType<typeof createOrgNamespace>;
  readonly admin: ReturnType<typeof createAdminNamespace>;

  /** HTTP client config (as `createClient()`), or any {@link FlamingoTransport}. */
  constructor(configOrTransport: FlamingoClientConfig | FlamingoTransport) {
    this.transport =
      "withDatabase" in configOrTransport ? configOrTransport : new HttpTransport(configOrTransport);
    this.org = createOrgNamespace(this.transport);
    this.admin = createAdminNamespace(this.transport);
    const pool = {
      transport: this.transport,
      ledger: this.ledger,
      sharedLives: this.sharedLives,
      lastSnapshots: this.lastSnapshots,
    };
    this.collectionDeps = {
      transport: this.transport,
      ledger: this.ledger,
      uploadAsset: (asset) => this.uploadAsset(asset),
      subscribe: (collection, collectionGroup, recursive, subOpts, callbacks) =>
        subscribeLiveQuery(this.transport, collection, collectionGroup, recursive, subOpts, callbacks),
      acquireLive: (params) => acquireLiveQuery(pool, params),
    };
  }

  /**
   * This database's `env`, held over one connection until `env.close()`: `env.CALLER` (who you
   * are), `env.DB` (the database as you, Security Rules enforced) and each stored binding `allow
   * invoke` admits you to, by name (`env.TRACKER`). A binding is a live object, one instance for
   * this connection: call its methods, and those of the objects they return, directly; calls on
   * a result you have not awaited are pipelined. Bindings are trusted server code: they decide
   * what you may do. If the connection breaks, get `env` again.
   *
   * ```ts
   * const env = await db.env<{ TRACKER: Tracker }>();
   * await env.TRACKER.issue("ENG-104").move("done");   // one round trip
   * ```
   */
  async env<Bindings extends object = {}>(): Promise<FlamingoEnv<Bindings>> {
    const connection = await this.transport.openDatabase();
    try {
      return envOf<Bindings>(connection, await connection.db.env());
    } catch (err) {
      connection.close();
      throw normalizeRpcError(err);
    }
  }

  /** Clear cached live-query snapshots (both in-memory and persistent IndexedDB / shell cache). */
  async clearCache(): Promise<void> {
    this.lastSnapshots.clear();
    await this.transport.cache?.clear();
  }

  /**
   * Execute pipelined Cap'n Web RPC calls in a single HTTP round trip (HTTP clients only; hosted
   * pages reach just their own database).
   */
  async withRpc<T>(fn: (handles: RpcHandles) => Promise<T>): Promise<T> {
    if (!(this.transport instanceof HttpTransport)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "withRpc() is only available on HTTP clients (createClient()).");
    }
    return this.transport.withRpc(fn);
  }

  /** Read a line range or search matches inside a text-based `$asset` field on a record. */
  async readAssetText(input: {
    path: string;
    field?: string;
    startLine?: number;
    endLine?: number;
    query?: string;
    caseSensitive?: boolean;
  }): Promise<ReadRecordAssetResult> {
    return readRecordAssetText(this.transport, input);
  }

  /**
   * Apply atomic find/replace partial edits directly to a text-based `$asset` field on a record.
   */
  async editAsset(input: {
    path: string;
    field?: string;
    edits: AssetTextEdit[];
    ifVersion?: number;
  }): Promise<EditRecordAssetResult> {
    return editRecordAsset(this.transport, input);
  }

  /**
   * Upload an AssetUpload: `<1 MiB` in one request; larger files as their upload intent says (one
   * `PUT`, or in parts with bounded concurrency and retries). A `File` or `Blob` is read part by
   * part, never into memory as a whole.
   */
  async uploadAsset(asset: AssetUpload): Promise<{ $asset: string }> {
    return this.transport.uploadAsset(asset.data, asset.filename, asset.mimeType);
  }

  collection<TData extends object = Record<string, unknown>>(
    collectionPath: string,
    opts?: { schema?: StandardSchemaLike<TData> },
  ) {
    return createCollectionHandle(this.collectionDeps, collectionPath, opts);
  }

  collectionGroup<TData extends object = Record<string, unknown>>(
    collectionName: string,
    opts?: { schema?: StandardSchemaLike<TData> },
  ) {
    return createCollectionGroupHandle(this.collectionDeps, collectionName, opts);
  }

  /**
   * Query a path prefix recursively (matching the document at `prefix` and all nested
   * subcollections/documents underneath it, or `"*"` for the whole database).
   */
  async queryTree<TData extends object = Record<string, unknown>>(
    prefix: string,
    q: QueryOptions = {},
  ): Promise<QueryResponse<TData>> {
    return queryTreeRecords<TData>(this.transport, prefix, q);
  }

  /**
   * Subscribe recursively to a document or collection prefix (e.g. `"boards/brd_1"` watches the board
   * document itself, all threads underneath it, and all replies underneath those threads).
   * Delivers `onOverflow` (or `onError` with `SUBSCRIPTION_OVERFLOW`) if updates are skipped.
   */
  subscribeTree<TData extends object = Record<string, unknown>>(
    prefix: string,
    subOpts: SubscribeOptions,
    callbacks: SubscribeCallbacks<TData>,
  ): () => void {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
    return subscribeLiveQuery(this.transport, cleanPrefix, false, true, subOpts, callbacks);
  }

  /**
   * Managed reactive live query over a document or collection prefix (e.g. `"issues/iss_1"`
   * watches the issue and all nested subcollections underneath it).
   */
  liveTree<TData extends object = Record<string, unknown>>(
    prefix: string,
    liveOpts: LiveQueryOptions = {},
  ): LiveQuery<TData> {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
    return this.collectionDeps.acquireLive<TData>({
      collection: cleanPrefix,
      collectionGroup: false,
      recursive: true,
      options: liveOpts,
    });
  }

  async batch(
    operations: BatchOperation[],
    options?: { idempotencyKey?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return runBatch(this.transport, this.ledger, operations, options);
  }

  /**
   * The people of the organization who have signed in to Flamingo, by name: whom a record can point
   * at with `userRef(person)`. Guests cannot ask.
   */
  async people(): Promise<Person[]> {
    return this.transport.withDatabase((db) => db.people());
  }

  async verifyIdentity(identity: IdentityValue, expected?: { path?: string; field?: string }) {
    return this.transport.withDatabase((db) => db.verifyIdentity(identity, expected));
  }

  /**
   * Join an ephemeral realtime presence room over this database's WebSocket for multiplayer
   * cursors, active selections, typing indicators, or custom ephemeral broadcasts (zero SQLite writes).
   *
   * ```ts
   * const room = db.presence<{ cursor: { x: number; y: number } | null }>("canvas:main", {
   *   initialState: { cursor: null },
   * });
   * room.subscribe(({ others }) => renderCursors(others));
   * room.update({ cursor: { x: 120, y: 240 } });
   * room.broadcast("reaction", { emoji: "🔥" });
   * ```
   */
  presence<TState extends object = Record<string, unknown>>(
    room: string,
    options?: PresenceRoomOptions<TState>,
  ): PresenceRoom<TState> {
    return createPresenceRoom<TState>(this.transport, room, options);
  }
}

export function createClient(config: FlamingoClientConfig): FlamingoClient {
  return new FlamingoClient(config);
}

export type { Person, PresenceAgentInfo, UserMarker } from "@flamingo/protocol";
export { Asset, AssetUpload, siteRef, op, ref, ts, userRef };
export type { SiteRpcApi, QueryOptions, StandardSchemaLike, SubscribeCallbacks, SubscribeOptions, SubscribeOverflowInfo };
export { createId, FlamingoError, isFlamingoError, toFlamingoError } from "@flamingo/protocol";
