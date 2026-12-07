import type { AssetStore } from "@flamingo/core";
import { FlamingoError, type StoredObjectRef } from "@flamingo/protocol";
import { notAwaitingUploadError, partCount, partSize, partSizeError, uploadTargetMovedError } from "../asset-urls.ts";

/**
 * Multipart uploads through the Worker: a file too large for one request (`UPLOAD_PART_BYTES`)
 * that cannot be uploaded straight to storage (its database encrypts its data, or the deployment
 * has no presigning credentials) is uploaded in parts, each a Worker-signed request.
 *
 * The state lives here, with the file's row: the storage's upload id and each received part's
 * number, size and entity tag (`_asset_uploads`, `_asset_upload_parts`), written in transactions;
 * every storage call happens outside them. A file has at most one upload, begun with its intent:
 *
 * - **open**: parts may be sent (again: a part sent twice replaces it) until the upload completes.
 *   Completing checks that every part is there with its exact size, assembles the object, and
 *   removes the upload's rows: the file then awaits its commit exactly as after a single-request
 *   upload, and no request can change its bytes (a late part or a second completion finds no
 *   upload: `NOT_FOUND`, as does any request once the file is committed).
 *   Storage assembling the object and the transaction recording it are separate steps: if the
 *   object is reset between them, the upload still looks open. A retried completion then finds the
 *   storage upload gone and the object assembled (of the file's exact size), and completes with it.
 * - **moved**: re-encryption moved the file to a new, encrypted object while it awaited its upload.
 *   The storage upload (under the old, plaintext name) is aborted, which discards its parts, and
 *   every later request for it fails with `VERSION_CONFLICT` (`upload_target_moved`). Until the
 *   abort succeeds the row keeps the storage's id, so it is retried (`abortPending`). (An object a
 *   completion assembled under the old name is queued for deletion by the move itself.)
 * - **aborting**: its client gave up. The file's row is gone; this row still names the storage
 *   upload and the object, until the storage upload is aborted and then the object deleted (an
 *   interrupted completion may have assembled it), in that order, so no completion can assemble an
 *   object after its deletion (`abortPending`, retried by asset GC). Then the row goes too.
 *
 * An upload left unfinished is aborted with its file when the file's intent expires (asset GC).
 * Whichever way an upload ends, no object is left that no row (nor queued deletion) names.
 */

export const UPLOAD_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _asset_uploads (
    asset_id TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL,
    object_key TEXT NOT NULL,
    storage_upload_id TEXT,
    part_bytes INTEGER NOT NULL,
    state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _asset_upload_parts (
    asset_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    etag TEXT NOT NULL,
    PRIMARY KEY (asset_id, part_number)
  );
`;

/** A multipart upload just begun in storage, to register with its file's row. */
export interface NewUpload {
  /** Flamingo's id for the upload (bound into its URLs). */
  uploadId: string;
  /** The object the storage upload assembles. */
  objectKey: string;
  storageUploadId: string;
  partBytes: number;
}

/** What a part's or an upload's URL names. */
export interface UploadTarget {
  assetId: string;
  uploadId: string;
}

type UploadRow = {
  asset_id: string;
  upload_id: string;
  object_key: string;
  storage_upload_id: string | null;
  part_bytes: number;
  state: "open" | "moved" | "aborting";
};

/** The file's row, as far as its upload is concerned. */
type FileRow = { id: string; object_key: string; object_key_id: string | null; status: string; size_bytes: number };

/** At most this many missing part numbers are named in the error. */
const MISSING_PARTS_REPORTED = 20;

export class AssetUploads {
  readonly #store: AssetStore;
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #ref: (row: FileRow) => Promise<StoredObjectRef>;
  readonly #scheduleAbortsSync: () => void;

  constructor(deps: {
    store: AssetStore;
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    /** How to write the object of a file's row (with its key: fails once the key is revoked). */
    ref(row: FileRow): Promise<StoredObjectRef>;
    /** Run {@link abortPending} soon (it retries aborts that failed). */
    scheduleAbortsSync(): void;
  }) {
    this.#store = deps.store;
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#ref = deps.ref;
    this.#scheduleAbortsSync = deps.scheduleAbortsSync;
  }

  /* ----------------------------- Beginning and registering ----------------------------- */

  /** Register a new upload (in the transaction that inserts its file's row). */
  openSync(assetId: string, upload: NewUpload): void {
    this.#sql.exec(
      `INSERT INTO _asset_uploads (asset_id, upload_id, object_key, storage_upload_id, part_bytes, state)
       VALUES (?, ?, ?, ?, ?, 'open')`,
      assetId,
      upload.uploadId,
      upload.objectKey,
      upload.storageUploadId,
      upload.partBytes,
    );
  }

  /** An upload begun in storage whose file was never registered: abort it. */
  async discard(upload: NewUpload): Promise<void> {
    await this.#store.abortMultipartUpload(upload.objectKey, upload.storageUploadId);
  }

  /** Whether the file is uploaded in parts (it has an upload, open or moved). */
  hasUploadSync(assetId: string): boolean {
    return this.#rowSync(assetId) !== null;
  }

  /* ----------------------------- Parts ----------------------------- */

  /**
   * Where part `partNumber` (of exactly `sizeBytes`) of the upload goes, with the object's key,
   * while the file awaits it.
   */
  async partTarget(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number },
  ): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
    const { file, upload } = this.#awaitingSync(target);
    const expected = partSize(file.size_bytes, upload.part_bytes, part.partNumber);
    if (expected === null) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `This upload has no part ${part.partNumber} (it has parts 1 to ${partCount(file.size_bytes, upload.part_bytes)}).`,
        { details: { assetId: target.assetId, partNumber: part.partNumber, reason: "unknown_part" }, hint: "Upload each part to the URL the intent lists for it." },
      );
    }
    if (expected !== part.sizeBytes) throw partSizeError(target.assetId, part.partNumber, expected, part.sizeBytes);
    return { ref: await this.#ref(file), storageUploadId: upload.storage_upload_id! };
  }

  /**
   * Record a part that storage took (`etag`), or learn why it did not (`null`: the storage upload
   * no longer exists). The upload may have completed or moved while the part was sent.
   */
  async partStored(target: UploadTarget, part: { partNumber: number; sizeBytes: number; etag: string | null }): Promise<void> {
    const recorded = this.#transactionSync(() => {
      if (part.etag === null || this.#awaitingOrNullSync(target) === null) return false;
      this.#sql.exec(
        `INSERT INTO _asset_upload_parts (asset_id, part_number, size_bytes, etag) VALUES (?, ?, ?, ?)
         ON CONFLICT(asset_id, part_number) DO UPDATE SET size_bytes = excluded.size_bytes, etag = excluded.etag`,
        target.assetId,
        part.partNumber,
        part.sizeBytes,
        part.etag,
      );
      return true;
    });
    if (recorded) return;
    // A part that reached a moved upload: make sure it is gone (its abort may still be pending).
    if (this.#rowSync(target.assetId)?.state === "moved") await this.abortPending();
    this.#awaitingSync(target);
    throw notAwaitingUploadError();
  }

  /* ----------------------------- Completing and aborting ----------------------------- */

  /**
   * Assemble the uploaded parts into the file's object. Every part must be there, with its exact
   * size, adding up to the file's declared size. The file then awaits its commit.
   */
  async complete(target: UploadTarget): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
    const { file, upload } = this.#awaitingSync(target);
    const parts = this.#partsSync(target.assetId);
    const count = partCount(file.size_bytes, upload.part_bytes);
    const byNumber = new Map(parts.map((p) => [p.part_number, p]));
    const missing: number[] = [];
    for (let n = 1; n <= count; n++) {
      if (byNumber.get(n)?.size_bytes !== partSize(file.size_bytes, upload.part_bytes, n)) missing.push(n);
    }
    const total = parts.reduce((sum, p) => sum + p.size_bytes, 0);
    if (missing.length > 0 || parts.length !== count || total !== file.size_bytes) {
      throw new FlamingoError(
        "ASSET_NOT_UPLOADED",
        `${missing.length} of the ${count} parts of this upload have not been uploaded (${missing.slice(0, MISSING_PARTS_REPORTED).join(", ")}${missing.length > MISSING_PARTS_REPORTED ? ", …" : ""}).`,
        {
          details: { assetId: target.assetId, missingParts: missing.slice(0, MISSING_PARTS_REPORTED), missing: missing.length, reason: "parts_missing" },
          hint: "Upload the missing parts to their URLs in the intent, then complete the upload again.",
        },
      );
    }
    const ref = await this.#ref(file);
    let stored = await this.#store.completeMultipartUpload(
      ref,
      upload.storage_upload_id!,
      parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })),
    );
    if (stored === null) {
      // Storage no longer has the upload. If an earlier completion assembled the object and was
      // interrupted before recording it, the object is there with the file's exact size: only this
      // upload writes the file's object (its single-request upload is refused), so it is complete.
      const assembled = await this.#store.head(ref);
      if (assembled?.sizeBytes === file.size_bytes) stored = assembled;
    }
    const finished = this.#transactionSync(() => {
      // The file may have moved, expired or been aborted while storage assembled it.
      if (stored === null || this.#awaitingOrNullSync(target) === null) return false;
      this.removeSync([target.assetId]);
      // The file has its bytes from here on: re-encryption must copy them, not switch to an empty object.
      this.#sql.exec("UPDATE _assets SET uploaded_at = ? WHERE id = ?", Date.now(), target.assetId);
      return true;
    });
    if (finished) return { assetId: target.assetId, status: "staging", sizeBytes: stored!.sizeBytes };
    // Assembled under a name no file names any longer (in an encrypting database it could be
    // plaintext no migration reaches): nothing may stay there. The file was never committed to a
    // record, so no checkpoint's record references the object.
    if (stored !== null && !this.#objectNamedSync(upload.object_key)) await this.#store.delete([upload.object_key]);
    this.#awaitingSync(target);
    throw notAwaitingUploadError();
  }

  /**
   * Give up the upload: its parts are discarded and the file is removed. The file still awaits its
   * upload, so no record (nor any checkpoint's record) references it.
   */
  async abort(target: UploadTarget): Promise<{ assetId: string; aborted: true }> {
    const upload = this.#rowSync(target.assetId);
    // Asked again (the first answer was lost, or its storage steps are still to succeed).
    if (upload?.upload_id === target.uploadId && upload.state === "aborting") {
      await this.#abortQuietly();
      return { assetId: target.assetId, aborted: true };
    }
    // Decided in one transaction: the file goes, and this row names what is left to remove.
    this.#transactionSync(() => {
      this.#awaitingSync(target);
      this.#sql.exec("UPDATE _asset_uploads SET state = 'aborting' WHERE asset_id = ?", target.assetId);
      this.#sql.exec("DELETE FROM _asset_upload_parts WHERE asset_id = ?", target.assetId);
      this.#sql.exec("DELETE FROM _assets WHERE id = ? AND status = 'staging'", target.assetId);
      this.#scheduleAbortsSync();
    });
    await this.#abortQuietly();
    return { assetId: target.assetId, aborted: true };
  }

  /** {@link abortPending}, its failure left to the retry it scheduled (the abort itself is durable). */
  async #abortQuietly(): Promise<void> {
    try {
      await this.abortPending();
    } catch (err) {
      console.error("Aborting an upload in storage failed; asset GC retries it.", err);
    }
  }

  /* ----------------------------- Moving, cleaning up ----------------------------- */

  /**
   * The file moved to a new object (call in the transaction that moves it): an open upload of it
   * can no longer complete there, so it is marked moved, and its storage upload is to be aborted
   * ({@link abortPending}, run right after the transaction and retried by asset GC).
   */
  moveSync(assetId: string): boolean {
    const row = this.#rowSync(assetId);
    if (row?.state !== "open") return false;
    this.#sql.exec("UPDATE _asset_uploads SET state = 'moved' WHERE asset_id = ?", assetId);
    this.#sql.exec("DELETE FROM _asset_upload_parts WHERE asset_id = ?", assetId);
    this.#scheduleAbortsSync();
    return true;
  }

  /**
   * Finish what moved and aborting uploads leave to storage: abort the storage uploads of moved
   * ones not aborted yet; for aborting ones, abort the storage upload, then delete the object (an
   * interrupted completion may have assembled it), then forget the upload.
   */
  async abortPending(): Promise<void> {
    const pending = this.#sql
      .exec<Pick<UploadRow, "asset_id" | "upload_id" | "object_key" | "storage_upload_id" | "state">>(
        `SELECT asset_id, upload_id, object_key, storage_upload_id, state FROM _asset_uploads
         WHERE (state = 'moved' AND storage_upload_id IS NOT NULL) OR state = 'aborting'`,
      )
      .toArray();
    for (const row of pending) {
      if (row.storage_upload_id !== null) await this.#store.abortMultipartUpload(row.object_key, row.storage_upload_id);
      if (row.state === "moved") {
        this.#sql.exec(
          "UPDATE _asset_uploads SET storage_upload_id = NULL WHERE asset_id = ? AND storage_upload_id = ?",
          row.asset_id,
          row.storage_upload_id,
        );
        continue;
      }
      // Aborted first, so no completion can assemble the object after it is deleted. No file names
      // it: the file's row went with the decision to abort (the object name holds its asset id).
      await this.#store.delete([row.object_key]);
      this.#transactionSync(() => {
        if (this.#rowSync(row.asset_id)?.upload_id === row.upload_id) this.removeSync([row.asset_id]);
      });
    }
  }

  /**
   * These files are being removed (call in the transaction that removes their rows): their uploads,
   * if any, are marked aborting, so {@link abortPending} aborts each in storage and then deletes its
   * object (scheduled). Returns the objects those uploads will delete, which the caller must not
   * delete any other way: deleted before the storage upload is aborted, an object could be
   * assembled again.
   */
  abortSync(assetIds: string[]): Set<string> {
    const ids = JSON.stringify(assetIds);
    const keys = this.#sql
      .exec<{ object_key: string }>("SELECT object_key FROM _asset_uploads WHERE asset_id IN (SELECT value FROM json_each(?))", ids)
      .toArray()
      .map((r) => r.object_key);
    if (keys.length === 0) return new Set();
    this.#sql.exec("UPDATE _asset_uploads SET state = 'aborting' WHERE asset_id IN (SELECT value FROM json_each(?))", ids);
    this.#sql.exec("DELETE FROM _asset_upload_parts WHERE asset_id IN (SELECT value FROM json_each(?))", ids);
    this.#scheduleAbortsSync();
    return new Set(keys);
  }

  /** Abort every storage upload (the database is being purged). */
  async abortAll(): Promise<void> {
    const rows = this.#sql
      .exec<{ object_key: string; storage_upload_id: string }>(
        "SELECT object_key, storage_upload_id FROM _asset_uploads WHERE storage_upload_id IS NOT NULL",
      )
      .toArray();
    for (const row of rows) await this.#store.abortMultipartUpload(row.object_key, row.storage_upload_id);
  }

  /** The object of every upload, whatever its state (the database is being purged). */
  objectKeysSync(): string[] {
    return this.#sql.exec<{ object_key: string }>("SELECT object_key FROM _asset_uploads").toArray().map((r) => r.object_key);
  }

  /** Forget these files' uploads and parts. */
  removeSync(assetIds: string[]): void {
    const ids = JSON.stringify(assetIds);
    this.#sql.exec("DELETE FROM _asset_upload_parts WHERE asset_id IN (SELECT value FROM json_each(?))", ids);
    this.#sql.exec("DELETE FROM _asset_uploads WHERE asset_id IN (SELECT value FROM json_each(?))", ids);
  }

  /** Forget every upload (the database is being purged). */
  clearSync(): void {
    this.#sql.exec("DELETE FROM _asset_upload_parts; DELETE FROM _asset_uploads;");
  }

  /* ----------------------------- Reading state ----------------------------- */

  #rowSync(assetId: string): UploadRow | null {
    return this.#sql.exec<UploadRow>("SELECT * FROM _asset_uploads WHERE asset_id = ?", assetId).toArray()[0] ?? null;
  }

  #fileSync(assetId: string): FileRow | null {
    return (
      this.#sql
        .exec<FileRow>("SELECT id, object_key, object_key_id, status, size_bytes FROM _assets WHERE id = ?", assetId)
        .toArray()[0] ?? null
    );
  }

  #partsSync(assetId: string) {
    return this.#sql
      .exec<{ part_number: number; size_bytes: number; etag: string }>(
        "SELECT part_number, size_bytes, etag FROM _asset_upload_parts WHERE asset_id = ? ORDER BY part_number",
        assetId,
      )
      .toArray();
  }

  #objectNamedSync(objectKey: string): boolean {
    return this.#sql.exec("SELECT 1 FROM _assets WHERE object_key = ?", objectKey).toArray().length > 0;
  }

  /**
   * The file and its open upload, while the file awaits it at the object the upload writes;
   * otherwise throws why not: `VERSION_CONFLICT` (`upload_target_moved`) when it moved, else
   * `NOT_FOUND` (completed, committed, aborted, expired, or another upload).
   */
  #awaitingSync(target: UploadTarget): { file: FileRow; upload: UploadRow } {
    const found = this.#awaitingOrNullSync(target);
    if (found) return found;
    const upload = this.#rowSync(target.assetId);
    if (upload?.upload_id === target.uploadId && upload.state === "moved") throw uploadTargetMovedError(target.assetId);
    throw notAwaitingUploadError();
  }

  #awaitingOrNullSync(target: UploadTarget): { file: FileRow; upload: UploadRow } | null {
    const upload = this.#rowSync(target.assetId);
    if (upload?.upload_id !== target.uploadId || upload.state !== "open" || upload.storage_upload_id === null) return null;
    const file = this.#fileSync(target.assetId);
    if (file?.status !== "staging" || file.object_key !== upload.object_key) return null;
    return { file: { ...file, size_bytes: Number(file.size_bytes) }, upload: { ...upload, part_bytes: Number(upload.part_bytes) } };
  }
}
