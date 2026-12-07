import type {
  ActiveRulesBundle,
  AuthContext,
  BatchOperation,
  DatabaseRulesBundle,
  QueryRequest,
  QueryResponse,
  RecordEnvelope,
  StoredObjectRef,
  UsageEvent,
} from "@flamingo/protocol";

export interface MutationEventEnvelope {
  orgId: string;
  databaseId: string;
  seq: number;
  collectionPath: string;
  collectionName: string;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
}

/** Adapter seam for Cloudflare DO SQLite (v1) and a future self-hosted Postgres runtime. */
export interface StorageAdapter {
  getRecord(path: string, auth: AuthContext): Promise<RecordEnvelope | null>;
  queryRecords(req: QueryRequest, auth: AuthContext): Promise<QueryResponse>;
  createRecord(
    collection: string,
    data: Record<string, unknown>,
    auth: AuthContext,
    opts?: { id?: string; idempotencyKey?: string },
  ): Promise<RecordEnvelope>;
  updateRecord(
    path: string,
    patch: Record<string, unknown>,
    auth: AuthContext,
    opts?: { ifVersion?: number; idempotencyKey?: string },
  ): Promise<RecordEnvelope>;
  deleteRecord(
    path: string,
    auth: AuthContext,
    opts?: { ifVersion?: number; idempotencyKey?: string },
  ): Promise<{ deleted: true; path: string }>;
  batch(
    operations: BatchOperation[],
    auth: AuthContext,
    opts?: { idempotencyKey?: string },
  ): Promise<{ results: unknown[] }>;
  getRules(): Promise<ActiveRulesBundle>;
  applyRules(bundle: DatabaseRulesBundle, auth: AuthContext): Promise<{ version: number }>;
}

/** Adapter seam for in-DO hibernating WebSockets (v1) and future Node/Redis Pub/Sub. */
export interface RealtimeBus {
  publish(event: MutationEventEnvelope): Promise<void>;
}

/** What the asset store knows about a stored object (never its contents). */
export interface StoredObjectInfo {
  sizeBytes: number;
  /** The entity tag, quoted, as an HTTP `ETag` header carries it. */
  httpEtag: string;
  uploaded: Date;
}

/** A read of a stored object: its body, or none when the request's preconditions failed. */
export interface StoredObjectRead extends StoredObjectInfo {
  /**
   * The object's bytes (those of `range` when one was asked for), or `null` when the range asked
   * for cannot be satisfied (it starts at or beyond the object's end): nothing is to be sent.
   */
  body: ReadableStream | null;
  /** The bytes `body` holds when a range was asked for (`null`: the whole object). */
  range: { offset: number; length: number } | null;
}

/**
 * A stream body that was not exactly the `sizeBytes` it was announced with: nothing was stored.
 * {@link AssetStore} writes throw this (and nothing else) for that case, so callers can tell the
 * sender's mistake from storage trouble. `receivedBytes` is the body's length when it ended short,
 * or how far it had got when it ran past the size.
 */
export class ObjectBodySizeError extends Error {
  readonly expectedBytes: number;
  readonly receivedBytes: number;

  constructor(expectedBytes: number, receivedBytes: number) {
    super(`The body has ${receivedBytes > expectedBytes ? "more than " : ""}${receivedBytes} bytes; expected exactly ${expectedBytes}.`);
    this.name = "ObjectBodySizeError";
    this.expectedBytes = expectedBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * Adapter seam for the objects a database owns (files, hosted page files, site previews): Cloudflare
 * R2 + aws4fetch (v1) and future S3/MinIO. Every call names a {@link StoredObjectRef}, whose
 * `encryption` the caller must decide (`null` explicitly for an object stored without a customer
 * key), so no call site can forget an object's key.
 */
export interface AssetStore {
  /** The object's metadata, or `null` when it does not exist. */
  head(ref: StoredObjectRef): Promise<StoredObjectInfo | null>;
  /**
   * Read the object, or `null` when it does not exist. `range` takes an HTTP request's headers
   * (one `Range`; a missing, malformed or multi-range header reads the whole object). Conditional
   * headers are the caller's to evaluate, from the metadata returned.
   */
  get(ref: StoredObjectRef, options?: { range?: Headers }): Promise<StoredObjectRead | null>;
  /**
   * Store the object (a stream must be exactly `sizeBytes` long, or the write fails with
   * {@link ObjectBodySizeError} and stores nothing; any other failure is storage's).
   */
  put(
    ref: StoredObjectRef,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    options: { contentType: string; sizeBytes?: number },
  ): Promise<StoredObjectInfo>;
  /**
   * Store the object only if none exists under its name (atomically: of concurrent writes at most
   * one succeeds); `null` when one does, and nothing is stored. Same body rules as {@link put}.
   */
  create(
    ref: StoredObjectRef,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    options: { contentType: string; sizeBytes?: number },
  ): Promise<StoredObjectInfo | null>;
  /** Delete objects by key (a missing object is not an error; deleting needs no key). */
  delete(objectKeys: string[]): Promise<void>;
  /**
   * A URL to upload the object directly to storage, or `null` when the store cannot sign one: not
   * configured, or the object is stored under a customer key (signing would hand the key out).
   * Like {@link create}, the URL only creates the object: once one exists, it cannot replace it.
   * The returned `headers` must be sent exactly.
   */
  presignPut(
    ref: StoredObjectRef,
    params: { contentType: string; contentLength: number; expiresInSeconds?: number },
  ): Promise<{ url: string; headers: Record<string, string>; expiresAt: string } | null>;
  /** A URL to download the object directly from storage, or `null` (as for {@link presignPut}). */
  presignGet(ref: StoredObjectRef, params?: { expiresInSeconds?: number }): Promise<{ url: string; expiresAt: string } | null>;

  /**
   * Begin storing the object in parts (under its key, which every part must then be sent with):
   * returns the storage's id of the upload. Nothing exists under the object's name until
   * {@link completeMultipartUpload}; the caller must ensure nothing else writes that name meanwhile.
   * Parts are numbered from 1, every one but the last of the same size.
   */
  createMultipartUpload(ref: StoredObjectRef, options: { contentType: string }): Promise<string>;
  /**
   * Store one part (a stream must be exactly `sizeBytes` long, or nothing is stored and it fails
   * with {@link ObjectBodySizeError}; any other failure is storage's). Sending a part
   * number again replaces that part. Returns the part's entity tag, or `null` when the upload no
   * longer exists (completed or aborted).
   */
  uploadPart(
    ref: StoredObjectRef,
    uploadId: string,
    partNumber: number,
    body: ReadableStream | Uint8Array,
    sizeBytes: number,
  ): Promise<{ etag: string } | null>;
  /**
   * Assemble the parts (in part number order) into the object. Returns its metadata, or `null` when
   * the upload no longer exists (completed or aborted already).
   */
  completeMultipartUpload(
    ref: StoredObjectRef,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<StoredObjectInfo | null>;
  /** Discard an upload and its parts (one that no longer exists is not an error; aborting needs no key). */
  abortMultipartUpload(objectKey: string, uploadId: string): Promise<void>;
}

/** Adapter seam for DatabaseDO -> OrgDO RPC (v1) and future Stripe/OpenMeter/Postgres sinks. */
export interface MeterSink {
  ingest(events: UsageEvent[]): Promise<void>;
}
