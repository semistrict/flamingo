import { FlamingoError } from "@flamingo/protocol";
import { ColumnCodec, ENCRYPTED_TABLES, type DataCodec } from "./data-codec.ts";
import type { MetaAccess } from "./database-key-material.ts";

/**
 * Every database encrypts its data (record bodies, every other column holding content, its index
 * and its objects in asset storage) with its own data key, from its creation. A database created
 * before that stored plaintext: this module moves it to encrypted storage, once, and keeps
 * rollbacks from bringing plaintext back.
 *
 * The move ({@link upgradeSync}) happens in one transaction the first time the database is woken
 * under this version (its constructor): from then on every value it writes is sealed, and what it
 * already held is re-encrypted in small batches from its alarm ({@link migrateBatch}), rows first,
 * then objects, while reads understand both forms. Nothing in the move needs a key, so it never
 * waits for one; the batches do, and are retried with backoff when the key cannot be used.
 */

const META = {
  /** `"1"` once the database encrypts its data (set at creation; for an older database, by {@link DataEncryption.upgradeSync}). */
  flag: "data_encryption",
  /** While existing rows are re-encrypted: where the next batch starts (JSON {@link MigrationCursor}). */
  migration: "data_encryption_migration",
} as const;

/** The table (index into {@link ENCRYPTED_TABLES}) and the last rowid re-encrypted in it. */
interface MigrationCursor {
  table: number;
  after: number;
}

/** A batch re-encrypts at most this many rows… */
const MIGRATION_BATCH_ROWS = 250;
/** …and stops early once it has rewritten this much text. */
const MIGRATION_BATCH_BYTES = 4 * 1024 * 1024;
/**
 * Rows are read this many at a time, so the byte budget is checked before much more is in memory:
 * one row can hold a document of the largest allowed size.
 */
const MIGRATION_READ_ROWS = 4;

/**
 * What a checkpoint records about the database's storage at its bookmark: `reencrypting` (rows
 * or objects stored in plaintext before the database started encrypting were still being
 * re-encrypted) or `encrypted` (nothing plaintext left). `plain` is what checkpoints taken before
 * the database started encrypting recorded (and `NULL`, older ones still): only stored values
 * carry it.
 */
export type CheckpointEncryption = "plain" | "reencrypting" | "encrypted";

export interface DataEncryptionStatus {
  /**
   * Rows stored in plaintext still to re-encrypt, counting each object in asset storage still to
   * re-encrypt as one (all stay readable meanwhile); 0 once done (or for a database that never
   * stored plaintext).
   */
  remainingRows: number;
}

/** Re-encrypting the objects in asset storage a database stored before it encrypted its data. */
export interface ObjectMigration {
  /** Start (in the transaction that moves the database to encrypted storage). */
  startMigrationSync(): void;
  migratingSync(): boolean;
  remainingSync(): number;
  /** Re-encrypt the next bounded batch; `true` once every object is done. */
  migrateBatch(): Promise<boolean>;
}

export class DataEncryption {
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #meta: MetaAccess;
  readonly #codec: () => DataCodec;
  readonly #onUpgradedSync: () => void;
  readonly #objects: () => ObjectMigration;

  constructor(deps: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    meta: MetaAccess;
    codec(): DataCodec;
    /**
     * What else changes, in the same transaction, when a database that stored plaintext starts
     * encrypting (e.g. drop what cannot be kept encrypted, schedule the re-encryption).
     */
    onUpgradedSync(): void;
    /** The database's objects in asset storage (re-encrypted after its rows). */
    objects(): ObjectMigration;
  }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#meta = deps.meta;
    this.#codec = deps.codec;
    this.#onUpgradedSync = deps.onUpgradedSync;
    this.#objects = deps.objects;
  }

  /**
   * Whether the database may still hold plaintext it has not started to re-encrypt: it was created
   * before every database encrypted its data, and has not been woken since ({@link upgradeSync}).
   */
  needsUpgradeSync(): boolean {
    return this.#meta.get(META.flag) !== "1";
  }

  /** A new database (call in the transaction that creates it): it holds nothing in plaintext. */
  markNewSync(): void {
    this.#meta.set(META.flag, "1");
  }

  /**
   * Move a database that stored plaintext to encrypted storage (call inside a transaction): from
   * now on every value it writes is sealed, and what it holds is re-encrypted from the alarm. A
   * no-op once done.
   */
  upgradeSync(): void {
    if (!this.needsUpgradeSync()) return;
    this.#meta.set(META.flag, "1");
    if (this.#hasRowsToMigrateSync()) this.#meta.set(META.migration, JSON.stringify({ table: 0, after: 0 } satisfies MigrationCursor));
    this.#objects().startMigrationSync();
    this.#onUpgradedSync();
  }

  /* ----------------------------- Rolling back ----------------------------- */

  /** What a checkpoint taken now records (read before its bookmark is taken). */
  checkpointStateSync(): CheckpointEncryption {
    return this.pendingSync() ? "reencrypting" : "encrypted";
  }

  /**
   * Refuse to roll back to a checkpoint taken before this database's data was fully encrypted,
   * decided from what the checkpoint recorded when its bookmark was taken (`null`: it recorded
   * nothing, i.e. it predates the record, which counts as before). A rollback restores the whole
   * database as it was, so:
   *
   * - from before it started encrypting, it would bring back its data unencrypted, and a database
   *   that does not know it has plaintext to re-encrypt;
   * - from while it was re-encrypting, it would bring back plaintext rows, and rows naming
   *   plaintext objects that re-encryption has deleted since (object storage is not rolled back):
   *   those files would be lost.
   */
  assertRestorableSync(checkpointId: string, then: CheckpointEncryption | null): void {
    if (then === "encrypted") return;
    const reason = then === "reencrypting" ? "checkpoint_during_reencryption" : "checkpoint_before_encryption";
    throw new FlamingoError(
      "INVALID_QUERY",
      then === "reencrypting"
        ? `Checkpoint '${checkpointId}' cannot be restored: it was taken while this database was still encrypting the data and files it had stored unencrypted. Restoring it would bring that unencrypted data back, and lose the files encrypted since.`
        : `Checkpoint '${checkpointId}' cannot be restored: it was taken before this database encrypted its data. Restoring it would bring the data back unencrypted.`,
      {
        details: { checkpointId, reason },
        hint: "Every database now encrypts its data, so checkpoints from before its data was fully encrypted cannot be restored. Roll back to a checkpoint taken since (org_inspect({ section: 'encryption' }) no longer lists the database in dataEncryption.pending), or write the documents you need back by hand.",
      },
    );
  }

  /* ----------------------------- Re-encrypting existing rows ----------------------------- */

  /** Whether rows stored in plaintext are still being re-encrypted. */
  migratingSync(): boolean {
    return this.#meta.get(META.migration) !== null;
  }

  /** Whether anything stored in plaintext (rows or objects) is still to re-encrypt. */
  pendingSync(): boolean {
    return this.migratingSync() || this.#objects().migratingSync();
  }

  /**
   * Re-encrypt the next bounded batch: rows first (in one transaction), then the objects in asset
   * storage. Returns `true` once everything is encrypted.
   */
  async migrateBatch(): Promise<boolean> {
    if (this.migratingSync()) {
      this.migrateBatchSync();
      return !this.pendingSync();
    }
    return this.#objects().migrateBatch();
  }

  /**
   * Re-encrypt the next bounded batch of plaintext rows, in one transaction, and store where the
   * next batch starts. Returns `true` once every row is encrypted.
   */
  migrateBatchSync(): boolean {
    return this.#transactionSync(() => {
      const raw = this.#meta.get(META.migration);
      if (raw === null) return true;
      const cursor = JSON.parse(raw) as MigrationCursor;
      const codec = this.#codec();
      let rows = 0;
      let bytes = 0;
      while (cursor.table < ENCRYPTED_TABLES.length && rows < MIGRATION_BATCH_ROWS && bytes < MIGRATION_BATCH_BYTES) {
        const { table, rowKey, columns } = ENCRYPTED_TABLES[cursor.table]!;
        const want = Math.min(MIGRATION_READ_ROWS, MIGRATION_BATCH_ROWS - rows);
        const batch = this.#sql
          .exec<Record<string, SqlStorageValue>>(
            `SELECT rowid AS _rowid, ${[...rowKey, ...columns].join(", ")} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
            cursor.after,
            want,
          )
          .toArray();
        for (const row of batch) {
          const key = rowKey.map((c) => row[c] as string | number);
          const plaintext = columns.filter((c) => ColumnCodec.isPlaintext(row[c]));
          if (plaintext.length > 0) {
            this.#sql.exec(
              `UPDATE ${table} SET ${plaintext.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`,
              ...plaintext.map((c) => codec.column(table, c).encodeText(key, row[c] as string)),
              row._rowid!,
            );
            bytes += plaintext.reduce((n, c) => n + (row[c] as string).length, 0);
          }
          rows++;
          cursor.after = row._rowid as number;
          if (bytes >= MIGRATION_BATCH_BYTES) break;
        }
        if (batch.length < want && bytes < MIGRATION_BATCH_BYTES) {
          cursor.table++;
          cursor.after = 0;
        }
      }
      if (cursor.table >= ENCRYPTED_TABLES.length) {
        this.#meta.delete(META.migration);
        return true;
      }
      this.#meta.set(META.migration, JSON.stringify(cursor));
      return false;
    });
  }

  statusSync(): DataEncryptionStatus {
    return { remainingRows: this.#remainingRowsSync() + this.#objects().remainingSync() };
  }

  #remainingRowsSync(): number {
    const raw = this.#meta.get(META.migration);
    if (raw === null) return 0;
    const cursor = JSON.parse(raw) as MigrationCursor;
    let remaining = 0;
    ENCRYPTED_TABLES.forEach(({ table }, i) => {
      if (i < cursor.table) return;
      const after = i === cursor.table ? cursor.after : 0;
      remaining += this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE rowid > ?`, after).one().n;
    });
    return remaining;
  }

  #hasRowsToMigrateSync(): boolean {
    return ENCRYPTED_TABLES.some(({ table }) => this.#sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0);
  }
}
