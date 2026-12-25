import { createHmac } from "node:crypto";
import { buildAssetObjectKey, type AssetStore } from "@flamingo/core";
import {
  createId,
  FlamingoError,
  MAX_ASSET_BYTES,
  type AssetIntentResponse,
  type ObjectEncryption,
  type StoredObjectRef,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  assetDownloadUrl,
  assetMultipartUrls,
  assetUploadUrl,
  partCount,
  UPLOAD_PART_BYTES,
  uploadTtlSeconds,
  type AssetUrlContext,
} from "../asset-urls.ts";
import { AssetUploads, type NewUpload } from "./asset-uploads.ts";
import type { DatabaseKeyring, KeyScope } from "./database-keyring.ts";

/**
 * The objects a database owns in asset storage: its files (`$asset` objects in every state), the
 * large contents of its Git repository and site builds, and its site preview image. This module
 * decides each object's name and the key it is stored under; every read and write goes through the
 * {@link AssetStore} seam.
 *
 * Every object is stored with a customer-supplied key (R2 SSE-C) unique to the object:
 * HMAC-SHA-256 of the object's name under the `assets` subkey of the database's platform-wrapped
 * data key. Each file's row records the id of the data key its object is stored under
 * (`_assets.object_key_id`), so every read dispatches per object.
 *
 * **Invariant: an object that a record of a restorable checkpoint can reference is never deleted.**
 * A point-in-time rollback (back `RESTORE_WINDOW_MS` at most, `restore-window.ts`) restores the
 * database's rows but not object storage, so deleting such an object would leave a restored record
 * referencing a file with nothing behind it:
 *
 * - **Orphaned files** keep their row and object for the whole restore window after their last
 *   reference went (asset GC).
 * - **Files never committed to a record** (an expired upload intent, a small upload never
 *   referenced, an aborted multipart upload) are not restorable content and go once they expire.
 * - **Git objects and site builds** nothing uses any more lose their row at once, and their object
 *   once the restore window has passed ({@link DatabaseObjects.queueDeletesSync}).
 * - **The site preview** lives in the organization's records, which a database rollback does not
 *   restore.
 * - **Purging a database** deletes its checkpoints with it.
 */

export const OBJECT_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _object_deletes (
    object_key TEXT PRIMARY KEY,
    delete_after INTEGER NOT NULL
  );
`;

export const OBJECT_COLUMN_MIGRATIONS = [
  ["_assets", "object_key_id", "TEXT"],
  // When an upload through the Worker was acknowledged as stored (see `noteUploadedSync`).
  ["_assets", "uploaded_at", "INTEGER"],
] as const;

const OBJECT_KEY_INFO = "flamingo-object-v1\u0000";

/** The customer key of one object: HMAC-SHA-256 of its name under an `assets` subkey. */
export function deriveObjectKey(assetsSubkey: Uint8Array, objectKey: string): Uint8Array {
  return new Uint8Array(createHmac("sha256", assetsSubkey).update(OBJECT_KEY_INFO + objectKey, "utf8").digest());
}

/**
 * Where a database's site preview image comes from: `submitted` by a client, or `rendered` by this
 * server's browser.
 */
export type SitePreviewSource = "submitted" | "rendered";

/**
 * Where a database's site preview image is stored, under data key `keyId` (whose id the name
 * carries). Each source has a name of its own, so that a rendering that finishes late never
 * overwrites an image submitted meanwhile.
 */
function sitePreviewObjectKey(orgId: string, databaseId: string, keyId: string, source: SitePreviewSource): string {
  return `site-previews/${orgId}/${databaseId}.${source === "submitted" ? "submitted." : ""}${keyId}.png`;
}

/** A stored site preview, as the organization's records name it. */
export interface StoredSitePreview {
  objectKey: string;
  keyId: string | null;
  source: SitePreviewSource;
}

/** A file's row, as far as its object is concerned. */
export type AssetObjectRow = {
  object_key: string;
  object_key_id: string | null;
};

/** An object to write (always under a customer key), and the data key id to record for it. */
export interface NewObject {
  ref: StoredObjectRef & { encryption: ObjectEncryption };
  keyId: string;
}

/** How a new file is to be uploaded: the intent's URLs, when they expire, and a multipart upload begun in storage. */
export interface UploadIntent {
  fields: Pick<AssetIntentResponse, "uploadUrl" | "uploadHeaders" | "expiresAt" | "multipart">;
  expiresAt: number;
  /** Register with the file's row ({@link AssetUploads.openSync}); `null` for a single-request upload. */
  upload: NewUpload | null;
}

export class DatabaseObjects {
  readonly store: AssetStore;
  readonly uploads: AssetUploads;
  /**
   * The part size of multipart uploads ({@link UPLOAD_PART_BYTES}; tests set a small one, at least
   * the storage's 5 MiB minimum, instead of uploading hundreds of megabytes).
   */
  uploadPartBytes = UPLOAD_PART_BYTES;
  readonly #env: Env;
  readonly #sql: SqlStorage;
  readonly #keyring: DatabaseKeyring;
  readonly #scope: () => KeyScope;
  readonly #scheduleDeletesSync: (at: number) => void;

  constructor(deps: {
    env: Env;
    store: AssetStore;
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    keyring: DatabaseKeyring;
    scope(): KeyScope;
    /** Run {@link drainDeletes} at (or soon after) `at`. */
    scheduleDeletesSync(at: number): void;
  }) {
    this.store = deps.store;
    this.#env = deps.env;
    this.#sql = deps.sql;
    this.#keyring = deps.keyring;
    this.#scope = deps.scope;
    this.#scheduleDeletesSync = deps.scheduleDeletesSync;
    this.uploads = new AssetUploads({
      store: deps.store,
      sql: deps.sql,
      transactionSync: deps.transactionSync,
      ref: (row) => this.ref(row),
      scheduleAbortsSync: () => deps.scheduleDeletesSync(Date.now()),
    });
  }

  /* ----------------------------- Naming objects and their keys ----------------------------- */

  /** How to read the object of a file's row (with the key its row records). */
  async ref(row: AssetObjectRow): Promise<StoredObjectRef & { encryption: ObjectEncryption }> {
    if (!row.object_key_id) {
      throw new FlamingoError("INTERNAL_ERROR", `Stored object '${row.object_key}' is missing its encryption key id.`, {
        retryable: false,
      });
    }
    return {
      objectKey: row.object_key,
      encryption: await this.#encryption(row.object_key, row.object_key_id),
    };
  }

  /** Where a new file's object goes, under the current data key. */
  async newAsset(assetId: string): Promise<NewObject> {
    const { orgId, databaseId } = this.#scope();
    return this.#newObject((keyId) => buildAssetObjectKey(orgId, databaseId, assetId, keyId));
  }

  /** Where a site preview image from `source` is written now. */
  async newSitePreview(source: SitePreviewSource): Promise<NewObject> {
    const { orgId, databaseId } = this.#scope();
    return this.#newObject((keyId) => sitePreviewObjectKey(orgId, databaseId, keyId, source));
  }

  /**
   * Where a content of the site's code is written: `name` says what it is (`git/<oid>`). Each write
   * gets an object of its own, so deleting one never takes away the same content stored again.
   */
  async newContent(name: string): Promise<NewObject> {
    const { orgId, databaseId } = this.#scope();
    return this.#newObject((keyId) => `orgs/${orgId}/sites/${databaseId}/${name}.${crypto.randomUUID()}.${keyId}`);
  }

  /**
   * How to read the stored site preview, or `null` when it must not be served: not this database's
   * preview, or a legacy one stored without a customer key (it is rendered again, encrypted).
   */
  async storedSitePreview(stored: StoredSitePreview): Promise<StoredObjectRef | null> {
    if (stored.keyId === null) return null;
    const { orgId, databaseId } = this.#scope();
    if (stored.objectKey !== sitePreviewObjectKey(orgId, databaseId, stored.keyId, stored.source)) return null;
    return this.ref({ object_key: stored.objectKey, object_key_id: stored.keyId });
  }

  async #newObject(name: (keyId: string) => string): Promise<NewObject> {
    const keyId = (await this.#keyring.ensureReady()).keyId;
    const objectKey = name(keyId);
    return { ref: { objectKey, encryption: await this.#encryption(objectKey, keyId) }, keyId };
  }

  async #encryption(objectKey: string, keyId: string): Promise<ObjectEncryption> {
    const dataKey = await this.#keyring.key(keyId);
    return { keyId, key: deriveObjectKey(dataKey.subkeyBytes("assets"), objectKey) };
  }

  /* ----------------------------- Uploads and URLs ----------------------------- */

  /** Refuse a file larger than any database accepts ({@link MAX_ASSET_BYTES}, whatever its upload path). */
  assertAcceptsSize(sizeBytes: number): void {
    if (sizeBytes <= MAX_ASSET_BYTES) return;
    throw new FlamingoError("ASSET_TOO_LARGE", `Files are limited to ${MAX_ASSET_BYTES} bytes (5 GiB); this one has ${sizeBytes}.`, {
      details: { sizeBytes, maxBytes: MAX_ASSET_BYTES },
      hint: "Split the file into files of at most 5 GiB.",
    });
  }

  /** How URLs to this database's files are minted (relative to `origin`). */
  urlContext(origin: string | undefined): AssetUrlContext {
    const { orgId, databaseId } = this.#scope();
    return { env: this.#env, orgId, databaseId, origin };
  }

  /** A URL to download file `assetId` (it names the file: the Worker asks for its object and key when it is used). */
  downloadUrl(assetId: string, origin: string | undefined): Promise<{ url: string; expiresAt: string }> {
    return assetDownloadUrl(this.urlContext(origin), assetId);
  }

  /**
   * How a new file (`assetId`, to be stored as `ref`) is to be uploaded through the Worker: one
   * request, or, larger than one part, in parts: the storage upload is begun here, and is to be
   * registered with the file's row ({@link AssetUploads.openSync}) or discarded ({@link AssetUploads.discard}).
   */
  async uploadIntent(
    assetId: string,
    ref: StoredObjectRef,
    input: { mimeType: string; sizeBytes: number; origin: string | undefined },
  ): Promise<UploadIntent> {
    const ctx = this.urlContext(input.origin);
    const partBytes = this.uploadPartBytes;
    if (input.sizeBytes <= partBytes) {
      const single = await assetUploadUrl(ctx, assetId, input);
      return { fields: { uploadUrl: single.url, uploadHeaders: single.headers, expiresAt: single.expiresAt }, expiresAt: Date.parse(single.expiresAt), upload: null };
    }
    const exp = Date.now() + uploadTtlSeconds(partCount(input.sizeBytes, partBytes)) * 1000;
    const upload: NewUpload = {
      uploadId: createId("upload"),
      objectKey: ref.objectKey,
      storageUploadId: await this.store.createMultipartUpload(ref, { contentType: input.mimeType }),
      partBytes,
    };
    try {
      const multipart = await assetMultipartUrls(ctx, assetId, { uploadId: upload.uploadId, sizeBytes: input.sizeBytes, partBytes, exp });
      return { fields: { expiresAt: new Date(exp).toISOString(), multipart }, expiresAt: exp, upload };
    } catch (err) {
      await this.uploads.discard(upload);
      throw err;
    }
  }

  /** The text of a file's object, or `null` when the object is missing. */
  async readText(row: AssetObjectRow): Promise<string | null> {
    const read = await this.store.get(await this.ref(row));
    return read?.body ? new Response(read.body).text() : null;
  }

  /* ----------------------------- Deleting ----------------------------- */

  /** Delete objects later (at `after`), durably: the deletion survives restarts and is retried. */
  queueDeletesSync(objectKeys: readonly string[], after: number): void {
    if (objectKeys.length === 0) return;
    for (const objectKey of objectKeys) {
      this.#sql.exec(
        `INSERT INTO _object_deletes (object_key, delete_after) VALUES (?, ?)
         ON CONFLICT(object_key) DO UPDATE SET delete_after = MAX(delete_after, excluded.delete_after)`,
        objectKey,
        after,
      );
    }
    this.#scheduleDeletesSync(after);
  }

  /** Delete the queued objects that are due (at most 1,000 at a time), and schedule the next ones. */
  async drainDeletes(now: number): Promise<number> {
    await this.uploads.abortPending();
    const due = this.#sql
      .exec<{ object_key: string }>("SELECT object_key FROM _object_deletes WHERE delete_after <= ? LIMIT 1000", now)
      .toArray()
      .map((r) => r.object_key);
    if (due.length > 0) {
      await this.store.delete(due);
      this.#sql.exec("DELETE FROM _object_deletes WHERE object_key IN (SELECT value FROM json_each(?))", JSON.stringify(due));
    }
    const next = this.#sql.exec<{ at: number | null }>("SELECT MIN(delete_after) AS at FROM _object_deletes").one().at;
    if (next !== null) this.#scheduleDeletesSync(next);
    return due.length;
  }

  /** Every queued object key, due or not (the database is being purged). */
  queuedDeletesSync(): string[] {
    return this.#sql.exec<{ object_key: string }>("SELECT object_key FROM _object_deletes").toArray().map((r) => r.object_key);
  }

  /** Record that an upload through the Worker stored the file's bytes at `objectKey`. */
  noteUploadedSync(assetId: string, objectKey: string, sha256: string): boolean {
    return (
      this.#sql.exec(
        "UPDATE _assets SET uploaded_at = ?, sha256 = ? WHERE id = ? AND object_key = ?",
        Date.now(),
        sha256,
        assetId,
        objectKey,
      ).rowsWritten > 0
    );
  }
}
