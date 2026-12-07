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
  ASSET_URL_TTL_SECONDS,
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
import type { MetaAccess } from "./database-key-material.ts";

/**
 * The objects a database owns in asset storage: its files (`$asset` objects in every state, which
 * include hosted page files) and its site preview image. This module decides each object's name
 * and the key it is stored under; every read and write goes through the {@link AssetStore} seam.
 *
 * A database that encrypts its data stores every new object with a customer-supplied key (R2
 * SSE-C) unique to the object: HMAC-SHA-256 of the object's name under the `assets` subkey of a
 * data key. One object's key opens nothing else, and without the data key nobody (Flamingo
 * included) can derive it. Each file's row records the id of the data key its object is stored
 * under (`_assets.object_key_id`; `NULL` = stored without a customer key), so plaintext objects,
 * objects under older data keys and current ones coexist, and every read dispatches per object.
 *
 * Objects written before the database encrypted its data are re-encrypted by
 * {@link DatabaseObjects.migrateBatch} (from the `encrypt_data` alarm task): each is copied to a
 * new, encrypted object (its name carries the data key id), the row is switched to it in one
 * transaction, and the old object is deleted after a grace period through a durable queue
 * (`_object_deletes`). Interrupting at any point loses nothing: before the switch the old object
 * is still the one in use (the copy is simply rewritten next time), after it the queue still
 * holds the old object's deletion.
 *
 * **Invariant: an object that a record of a restorable checkpoint can reference is never deleted.**
 * A point-in-time rollback (back `RESTORE_WINDOW_MS` at most, `restore-window.ts`) restores the database's rows
 * but not object storage, so deleting such an object would leave a restored record referencing
 * a file with nothing behind it. Every way an object goes keeps to it:
 *
 * - **Orphaned files** (no record references them any longer) keep their row and object for the
 *   whole restore window after their last reference went (asset GC): every checkpoint from when a
 *   record referenced the file is older than that by then, and no longer restorable.
 * - **Files never committed to a record** (an expired upload intent, a small upload never
 *   referenced, a multipart upload its client aborted, an upload whose file moved or expired while
 *   it was stored) are not restorable content: a checkpoint can hold their row, but no record of
 *   it references them, so they go once they expire or are given up.
 * - **Objects re-encryption replaces** (the plaintext originals, after a grace period for URLs
 *   issued earlier) are named only by checkpoints taken before re-encryption completed, which are
 *   not restorable (`DataEncryption.assertRestorableSync`).
 * - **The site preview** lives in the organization's records, which a database rollback does not
 *   restore, so replacing or dropping it never matters here.
 * - **Purging a database** (it is being deleted) deletes its checkpoints with it: nothing can roll
 *   it back afterwards.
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

/**
 * Set while objects written before the database encrypted its data are still to re-encrypt, or
 * found missing: the current pass's {@link MigrationCursor} as JSON (`"1"`, written by earlier
 * versions: a new pass).
 */
const FILES_PENDING_META = "file_encryption";

/**
 * Where a pass over the plaintext files stands: the last rowid handled, and the files found
 * without their object. `onlyMissing`: the last pass found nothing else left (every remaining
 * plaintext file has no object), so nothing plaintext remains, and passes go on only to report the
 * missing files and to re-encrypt any whose object comes back.
 */
interface MigrationCursor {
  after: number;
  missing: string[];
  onlyMissing?: boolean;
}

const NEW_PASS: MigrationCursor = { after: 0, missing: [] };

/** At most this many ids of files whose object is missing are named in the error. */
const MISSING_IDS_REPORTED = 10;

/** Files re-encrypted per batch at most… */
const MIGRATION_BATCH_OBJECTS = 25;
/** …stopping early once this much has been copied. */
const MIGRATION_BATCH_BYTES = 256 * 1024 * 1024;
/**
 * How long a re-encrypted file's old object stays: until every direct storage URL issued for it
 * has expired (Worker-signed URLs name the file and follow it to its new object at once), and
 * requests already reading it can finish.
 */
const REPLACED_OBJECT_GRACE_MS = ASSET_URL_TTL_SECONDS * 1000;
/**
 * How long the old name of a file still awaiting its upload stays reserved: an upload URL minted
 * before the switch may still write there (that upload then fails to commit, and is deleted).
 */
const PENDING_UPLOAD_GRACE_MS = 60 * 60_000;

const OBJECT_KEY_INFO = "flamingo-object-v1\u0000";

/** The customer key of one object: HMAC-SHA-256 of its name under an `assets` subkey. */
export function deriveObjectKey(assetsSubkey: Uint8Array, objectKey: string): Uint8Array {
  return new Uint8Array(createHmac("sha256", assetsSubkey).update(OBJECT_KEY_INFO + objectKey, "utf8").digest());
}

/** Where a database's site preview image is stored (with the data key id when stored under a customer key). */
export function sitePreviewObjectKey(orgId: string, databaseId: string, keyId: string | null = null): string {
  return `site-previews/${orgId}/${databaseId}${keyId === null ? "" : `.${keyId}`}.png`;
}

/** A file's row, as far as its object is concerned. */
export type AssetObjectRow = {
  object_key: string;
  object_key_id: string | null;
};

/** An object to write, and the data key id to record for it. */
export interface NewObject {
  ref: StoredObjectRef;
  keyId: string | null;
}

/** How a new file is to be uploaded: the intent's URLs, when they expire, and a multipart upload begun in storage. */
export interface UploadIntent {
  fields: Pick<AssetIntentResponse, "uploadUrl" | "uploadHeaders" | "expiresAt" | "multipart">;
  expiresAt: number;
  /** Register with the file's row ({@link AssetUploads.openSync}); `null` for a single-request upload. */
  upload: NewUpload | null;
}

/** What re-encrypting files needs from the organization. */
export interface OrgPreviewAccess {
  /** Delete the database's site preview if it is stored without a customer key. */
  dropPlaintextSitePreview(databaseId: string): Promise<void>;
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
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #meta: MetaAccess;
  readonly #keyring: DatabaseKeyring;
  readonly #encrypts: () => boolean;
  readonly #scope: () => KeyScope;
  readonly #scheduleDeletesSync: (at: number) => void;
  readonly #org: (orgId: string) => OrgPreviewAccess;
  readonly #hasSite: () => boolean;
  readonly #scheduleMigrationSync: () => void;

  constructor(deps: {
    env: Env;
    store: AssetStore;
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    meta: MetaAccess;
    keyring: DatabaseKeyring;
    /** Whether the database encrypts its data (`DataEncryption.encryptsSync`). */
    encrypts(): boolean;
    scope(): KeyScope;
    /** Run {@link drainDeletes} at (or soon after) `at`. */
    scheduleDeletesSync(at: number): void;
    org(orgId: string): OrgPreviewAccess;
    /** Whether the database has hosted pages (so it may have a site preview). */
    hasSite(): boolean;
    /** Run the re-encryption ({@link migrateBatch}) soon. */
    scheduleMigrationSync(): void;
  }) {
    this.store = deps.store;
    this.#env = deps.env;
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#meta = deps.meta;
    this.#keyring = deps.keyring;
    this.#encrypts = deps.encrypts;
    this.#scope = deps.scope;
    this.#scheduleDeletesSync = deps.scheduleDeletesSync;
    this.#org = deps.org;
    this.#hasSite = deps.hasSite;
    this.#scheduleMigrationSync = deps.scheduleMigrationSync;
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
  async ref(row: AssetObjectRow): Promise<StoredObjectRef> {
    return {
      objectKey: row.object_key,
      encryption: row.object_key_id === null ? null : await this.#encryption(row.object_key, row.object_key_id),
    };
  }

  /** Where a new file's object goes, under the current data key when the database encrypts its data. */
  async newAsset(assetId: string): Promise<NewObject> {
    const { orgId, databaseId } = this.#scope();
    return this.#newObject((keyId) => buildAssetObjectKey(orgId, databaseId, assetId, keyId));
  }

  /** Where the site preview image is written now. */
  async newSitePreview(): Promise<NewObject> {
    const { orgId, databaseId } = this.#scope();
    return this.#newObject((keyId) => sitePreviewObjectKey(orgId, databaseId, keyId));
  }

  /**
   * How to read the stored site preview, or `null` when it must not be served: not this database's
   * preview, or stored without a customer key while the database encrypts its data.
   */
  async storedSitePreview(stored: { objectKey: string; keyId: string | null }): Promise<StoredObjectRef | null> {
    const { orgId, databaseId } = this.#scope();
    if (stored.objectKey !== sitePreviewObjectKey(orgId, databaseId, stored.keyId)) return null;
    if (stored.keyId === null && this.#encrypts()) return null;
    return this.ref({ object_key: stored.objectKey, object_key_id: stored.keyId });
  }

  async #newObject(name: (keyId: string | null) => string): Promise<NewObject> {
    if (!this.#encrypts()) return { ref: { objectKey: name(null), encryption: null }, keyId: null };
    const keyId = (await this.#keyring.ensureReady()).keyId;
    const objectKey = name(keyId);
    return { ref: { objectKey, encryption: await this.#encryption(objectKey, keyId) }, keyId };
  }

  /** The object's customer key (unwrapping or revalidating the data key as needed: fails once access is revoked). */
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

  /** How URLs to this database's objects are minted (Worker-signed ones relative to `origin`). */
  urlContext(origin: string | undefined): AssetUrlContext {
    const { orgId, databaseId } = this.#scope();
    return { env: this.#env, store: this.store, orgId, databaseId, origin };
  }

  async downloadUrl(row: AssetObjectRow & { id: string }, origin: string | undefined): Promise<{ url: string; expiresAt: string }> {
    return assetDownloadUrl(this.urlContext(origin), { assetId: row.id, ref: await this.ref(row) });
  }

  /**
   * How a new file (`assetId`, to be stored as `ref`) is to be uploaded: one request (straight to
   * storage when it can sign a URL, else through the Worker), or, through the Worker and larger
   * than one part, in parts: the storage upload is begun here, and is to be registered with the
   * file's row ({@link AssetUploads.openSync}) or discarded ({@link AssetUploads.discard}).
   */
  async uploadIntent(
    assetId: string,
    ref: StoredObjectRef,
    input: { mimeType: string; sizeBytes: number; origin: string | undefined },
  ): Promise<UploadIntent> {
    const ctx = this.urlContext(input.origin);
    const partBytes = this.uploadPartBytes;
    const single = await assetUploadUrl(ctx, { assetId, ref }, { ...input, maxWorkerBytes: partBytes });
    if (single) {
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
      const multipart = await assetMultipartUrls(ctx, { assetId }, { uploadId: upload.uploadId, sizeBytes: input.sizeBytes, partBytes, exp });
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
  queueDeleteSync(objectKey: string, after: number): void {
    this.#sql.exec(
      `INSERT INTO _object_deletes (object_key, delete_after) VALUES (?, ?)
       ON CONFLICT(object_key) DO UPDATE SET delete_after = MAX(delete_after, excluded.delete_after)`,
      objectKey,
      after,
    );
    this.#scheduleDeletesSync(after);
  }

  /** Delete the queued objects that are due (at most 1,000 at a time), and schedule the next ones. */
  async drainDeletes(now: number): Promise<number> {
    // Moved multipart uploads whose abort failed (or is still to run).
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

  /* ----------------------------- Re-encrypting existing objects ----------------------------- */

  /** The database just started encrypting its data: its existing objects (if any) are to be re-encrypted. */
  startMigrationSync(): void {
    const hasFiles = this.#sql.exec("SELECT 1 FROM _assets LIMIT 1").toArray().length > 0;
    if (hasFiles || this.#hasSite()) this.#meta.set(FILES_PENDING_META, JSON.stringify(NEW_PASS));
  }

  /**
   * A file was registered stored without a customer key (call in the transaction that inserts its
   * row): its name and key were chosen before an await, during which the database may have started
   * encrypting its data and even finished re-encrypting. Then it schedules its own re-encryption.
   */
  notePlaintextObjectSync(): void {
    if (!this.#encrypts()) return;
    if (!this.migratingSync()) this.#meta.set(FILES_PENDING_META, JSON.stringify(NEW_PASS));
    this.#scheduleMigrationSync();
  }

  /**
   * Whether plaintext objects may remain: not once only files whose object is missing are left (a
   * missing object holds no plaintext, so the database's checkpoints count as encrypted).
   */
  migratingSync(): boolean {
    const cursor = this.#cursorSync();
    return cursor !== null && !cursor.onlyMissing;
  }

  /** Objects still to re-encrypt, missing ones included (the site preview counts as one until it is dealt with). */
  remainingSync(): number {
    if (this.#cursorSync() === null) return 0;
    return Math.max(1, this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _assets WHERE object_key_id IS NULL").one().n);
  }

  #cursorSync(): MigrationCursor | null {
    const raw = this.#meta.get(FILES_PENDING_META);
    if (raw === null) return null;
    const parsed = raw.startsWith("{") ? (JSON.parse(raw) as Partial<MigrationCursor>) : {};
    return { after: parsed.after ?? 0, missing: parsed.missing ?? [], ...(parsed.onlyMissing ? { onlyMissing: true } : {}) };
  }

  /**
   * Re-encrypt the next bounded batch of objects. Returns `true` once every object is done.
   *
   * Each pass walks the plaintext files in rowid order. A file whose object is missing although it
   * is not awaiting its upload is left as it is (re-encrypting it would point its row at an object
   * that does not exist, and report the file done): at the end of the pass the error names it, the
   * task is retried with backoff and the organization shows the error as the database's
   * `lastError`, until the object is back or the file is gone (e.g. its record deleted and the file
   * collected). Once only such files are left, nothing plaintext remains: the plaintext site
   * preview is dropped and {@link migratingSync} turns false, so checkpoints taken from then on can
   * be rolled back to (their rows name the missing objects as they were; one that comes back is
   * re-encrypted by the next pass like any other).
   */
  async migrateBatch(): Promise<boolean> {
    const cursor = this.#cursorSync();
    if (cursor === null) return true;
    if (!this.#encrypts()) {
      this.#meta.delete(FILES_PENDING_META);
      return true;
    }
    const rows = this.#sql
      .exec<PlaintextFile & { rowid: number }>(
        "SELECT rowid, id, object_key, status, mime_type FROM _assets WHERE object_key_id IS NULL AND rowid > ? ORDER BY rowid LIMIT ?",
        cursor.after,
        MIGRATION_BATCH_OBJECTS,
      )
      .toArray();
    let bytes = 0;
    for (const row of rows) {
      const copied = await this.#reencrypt(row);
      if (copied === "missing") cursor.missing.push(row.id);
      // "later": the file stays plaintext and is not missing, so the pass below starts another for it.
      if (typeof copied === "number") bytes += copied;
      cursor.after = row.rowid;
      if (bytes >= MIGRATION_BATCH_BYTES) break;
    }
    if (rows.length === MIGRATION_BATCH_OBJECTS || bytes >= MIGRATION_BATCH_BYTES) {
      this.#meta.set(FILES_PENDING_META, JSON.stringify(cursor));
      return false;
    }
    // The pass is over: the next one starts from the first file again. Files left in plaintext
    // that this pass did not find missing (registered meanwhile) take another pass.
    const missing = new Set(cursor.missing);
    const othersLeftSync = () =>
      this.#sql
        .exec<{ id: string }>("SELECT id FROM _assets WHERE object_key_id IS NULL")
        .toArray()
        .some((r) => !missing.has(r.id));
    if (othersLeftSync()) {
      this.#meta.set(FILES_PENDING_META, JSON.stringify(NEW_PASS));
      return false;
    }
    // Every file is done, or missing: the site preview goes too (it is rendered again, encrypted, when next shown).
    const { orgId, databaseId } = this.#scope();
    await this.#org(orgId).dropPlaintextSitePreview(databaseId);
    const stillMissing = this.#transactionSync(() => {
      if (othersLeftSync()) {
        this.#meta.set(FILES_PENDING_META, JSON.stringify(NEW_PASS));
        return null;
      }
      const left = this.#sql
        .exec<{ id: string }>("SELECT id FROM _assets WHERE object_key_id IS NULL ORDER BY rowid")
        .toArray()
        .map((r) => r.id);
      if (left.length === 0) this.#meta.delete(FILES_PENDING_META);
      else this.#meta.set(FILES_PENDING_META, JSON.stringify({ ...NEW_PASS, onlyMissing: true } satisfies MigrationCursor));
      return left;
    });
    if (stillMissing === null) return false;
    if (stillMissing.length > 0) throw missingObjectsError(stillMissing);
    return true;
  }

  /**
   * An upload through the Worker stored the file's bytes at `objectKey` and is about to be
   * acknowledged: record it, with the SHA-256 the Worker computed of those bytes, if the file still
   * has its object there. Returns whether it does.
   *
   * Re-encryption reads a file's object and switches the file over later, in another transaction.
   * A file awaiting its upload has no object to copy, so it is switched to an empty encrypted
   * name. This mark is what tells that switch that bytes arrived in between, so it never leaves
   * an acknowledged upload behind under the old name (see `#reencrypt`).
   */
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

  /**
   * Copy one plaintext object to an encrypted one and switch its row over. Returns the bytes
   * copied; `"missing"` when the object is missing although the file is not awaiting its upload
   * (the row is then left as it is); or `"later"` when the file got its bytes while this ran
   * (the row is left as it is too, for the next pass to copy them).
   */
  async #reencrypt(row: PlaintextFile): Promise<number | "missing" | "later"> {
    const source = await this.store.get({ objectKey: row.object_key, encryption: null });
    // No object: only a file awaiting its upload may have none (the upload goes to the encrypted name from now on).
    if (!source?.body && row.status !== "staging") return "missing";
    const target = await this.newAsset(row.id);
    if (source?.body) {
      await this.store.put(target.ref, source.body, { contentType: row.mime_type, sizeBytes: source.sizeBytes });
    }
    const grace = source ? REPLACED_OBJECT_GRACE_MS : PENDING_UPLOAD_GRACE_MS;
    const switched = this.#transactionSync(() => {
      const current = this.#sql
        .exec<AssetObjectRow & { status: string; uploaded_at: number | null }>(
          "SELECT object_key, object_key_id, status, uploaded_at FROM _assets WHERE id = ?",
          row.id,
        )
        .toArray()[0];
      if (current?.object_key !== row.object_key || current.object_key_id !== null) {
        // The file was deleted or changed meanwhile: the copy is not needed (no row ever named it).
        this.queueDeleteSync(target.ref.objectKey, Date.now());
        return true;
      }
      // Nothing was copied because the file had no object when this read it. If an upload was
      // acknowledged since, or the file was committed (a direct upload verified at the old name),
      // its only bytes are under the old name: switching now would lose them.
      if (!source?.body && (current.status !== "staging" || current.uploaded_at !== null)) return false;
      this.#sql.exec("UPDATE _assets SET object_key = ?, object_key_id = ? WHERE id = ?", target.ref.objectKey, target.keyId, row.id);
      // Safe to delete after the grace period although checkpoints name it: only checkpoints taken
      // before re-encryption completed do, and those are not restorable (see the invariant above).
      this.queueDeleteSync(row.object_key, Date.now() + grace);
      // A multipart upload in flight wrote to the old (plaintext) name: it is aborted, its client told to upload again.
      this.uploads.moveSync(row.id);
      return true;
    });
    if (!switched) return "later";
    await this.uploads.abortPending();
    return source?.sizeBytes ?? 0;
  }
}

/** A plaintext file, as re-encryption needs it. */
type PlaintextFile = { id: string; object_key: string; status: string; mime_type: string };

function missingObjectsError(assetIds: string[]): FlamingoError {
  const named = assetIds.slice(0, MISSING_IDS_REPORTED);
  return new FlamingoError(
    "NOT_FOUND",
    `${assetIds.length} file(s) could not be re-encrypted because their object is missing from storage (${named.join(", ")}${assetIds.length > named.length ? ", …" : ""}); they are left as they are.`,
    {
      details: { assetIds: named, missing: assetIds.length },
      hint: "Upload the files again and point their records at the new files, or delete the records that reference them (unreferenced files are then collected). Re-encryption retries on its own.",
    },
  );
}
