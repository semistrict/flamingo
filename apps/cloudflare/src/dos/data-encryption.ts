import { FlamingoError, type KeyProviderId } from "@flamingo/protocol";
import { ColumnCodec, ENCRYPTED_TABLES, type DataCodec } from "./data-codec.ts";
import type { DatabaseKeyring } from "./database-keyring.ts";
import type { MetaAccess } from "./database-key-material.ts";

/**
 * Whether a database encrypts its record data (and its objects in asset storage) with its data
 * key, and moving an existing database to encrypted storage.
 *
 * A database encrypts its data once its data key has been wrapped by a provider the policy
 * ({@link encryptsDataUnder}) names: at creation, or from the moment a rewrap moves the key there.
 * The decision is one stored flag, set in the transaction that stores the key, and it is sticky:
 * moving the key back to the platform provider leaves the data encrypted.
 */

/**
 * The policy: whether a database whose data key `provider` wraps encrypts its data. Changing it
 * (e.g. to always) is enough: databases apply it the next time they are used.
 */
export function encryptsDataUnder(provider: KeyProviderId): boolean {
  return provider !== "platform";
}

const META = {
  /** `"1"` once the database encrypts its data (never cleared). */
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
 * What a checkpoint records about the database's encryption at its bookmark: `plain` (not
 * encrypting), `reencrypting` (encrypting, but rows or objects written before were still being
 * re-encrypted) or `encrypted` (encrypting, everything re-encrypted).
 */
export type CheckpointEncryption = "plain" | "reencrypting" | "encrypted";

export interface DataEncryptionStatus {
  /** Whether new values are encrypted. */
  encrypting: boolean;
  /**
   * Existing rows still to re-encrypt, counting each object in asset storage still to re-encrypt
   * as one (all stay readable meanwhile); 0 once done.
   */
  remainingRows: number;
}

/** Re-encrypting the objects in asset storage written before the database encrypted its data. */
export interface ObjectMigration {
  /** Start (in the transaction that turns encryption on). */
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
  readonly #keyring: DatabaseKeyring;
  readonly #codec: () => DataCodec;
  readonly #initialized: () => boolean;
  readonly #onTurnedOnSync: () => void;
  readonly #objects: () => ObjectMigration;

  constructor(deps: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    meta: MetaAccess;
    keyring: DatabaseKeyring;
    codec(): DataCodec;
    /** Whether the database exists yet (its metadata is stored). */
    initialized(): boolean;
    /**
     * What else changes, in the same transaction, when the database starts encrypting (e.g. drop
     * what cannot be kept encrypted, schedule the re-encryption of existing rows).
     */
    onTurnedOnSync(): void;
    /** The database's objects in asset storage (re-encrypted after its rows). */
    objects(): ObjectMigration;
  }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#meta = deps.meta;
    this.#keyring = deps.keyring;
    this.#codec = deps.codec;
    this.#initialized = deps.initialized;
    this.#onTurnedOnSync = deps.onTurnedOnSync;
    this.#objects = deps.objects;
  }

  /** The predicate: whether this database encrypts its data. */
  encryptsSync(): boolean {
    return this.#meta.get(META.flag) === "1";
  }

  /** A data key wrapped by `provider` was just stored (call inside that transaction). */
  noteKeySync(provider: KeyProviderId): void {
    if (encryptsDataUnder(provider)) this.turnOnSync();
  }

  /**
   * Start encrypting the database's data, whatever its key provider (call inside a transaction):
   * when its key moves to a provider the policy names, or when it is filled with a copy of a
   * database of its organization that encrypts its data. A no-op once it does.
   */
  turnOnSync(): void {
    if (this.encryptsSync()) return;
    this.#meta.set(META.flag, "1");
    if (this.#hasRowsToMigrateSync()) this.#meta.set(META.migration, JSON.stringify({ table: 0, after: 0 } satisfies MigrationCursor));
    this.#objects().startMigrationSync();
    this.#onTurnedOnSync();
  }

  /**
   * Before an entry into the database: apply the policy to the current key, then make every data
   * key usable when the database encrypts its data. `null` when there is nothing to wait for.
   */
  prepare(): Promise<void> | null {
    if (!this.#initialized()) return null;
    if (!this.encryptsSync()) {
      const provider = this.#keyring.currentProviderSync();
      if (provider && encryptsDataUnder(provider)) this.#transactionSync(() => this.noteKeySync(provider));
    }
    return this.encryptsSync() ? this.#keyring.prepareAll() : null;
  }

  /* ----------------------------- Rolling back ----------------------------- */

  /** What a checkpoint taken now records (read before its bookmark is taken). */
  checkpointStateSync(): CheckpointEncryption {
    if (!this.encryptsSync()) return "plain";
    return this.pendingSync() ? "reencrypting" : "encrypted";
  }

  /**
   * Refuse to roll back to a checkpoint taken before this database had finished moving to
   * encrypted storage. Decided from the database's state now (the restore cannot have undone it
   * yet) and what the checkpoint recorded when its bookmark was taken (`null`: it recorded nothing,
   * i.e. it predates the record, which counts as before). A rollback restores the whole database as
   * it was, so:
   *
   * - from before it started encrypting, it would bring back the encryption flag unset, the data
   *   key under the provider of the time and every value in plaintext: a database serving and
   *   writing plaintext without its organization's key;
   * - from while it was re-encrypting, it would bring back plaintext rows, and rows naming
   *   plaintext objects that re-encryption has deleted since (object storage is not rolled back):
   *   those files would be lost.
   */
  assertRestorableSync(checkpointId: string, then: CheckpointEncryption | null): void {
    if (!this.encryptsSync() || then === "encrypted") return;
    if (then === "reencrypting") {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Checkpoint '${checkpointId}' was taken while this database was still re-encrypting the data and files it held before it started encrypting; rolling back to it would bring back plaintext and lose the files re-encrypted since.`,
        {
          details: { checkpointId, reason: "checkpoint_during_reencryption" },
          hint: "Roll back to a checkpoint taken after re-encryption finished (org_encryption_get no longer lists the database in dataEncryption.pending), or write the documents you need back by hand.",
        },
      );
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Checkpoint '${checkpointId}' was taken before this database started encrypting its data; rolling back to it would bring its data back unencrypted.`,
      {
        details: { checkpointId, reason: "checkpoint_before_encryption" },
        hint: "Roll back to a checkpoint taken since the database started encrypting its data and finished re-encrypting it, or write the documents you need back by hand.",
      },
    );
  }

  /* ----------------------------- Re-encrypting existing rows ----------------------------- */

  /** Whether rows written before the database encrypted its data are still being re-encrypted. */
  migratingSync(): boolean {
    return this.#meta.get(META.migration) !== null;
  }

  /** Whether anything written before the database encrypted its data (rows or objects) is still to re-encrypt. */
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
    if (!this.encryptsSync()) return { encrypting: false, remainingRows: 0 };
    return { encrypting: true, remainingRows: this.#remainingRowsSync() + this.#objects().remainingSync() };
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
