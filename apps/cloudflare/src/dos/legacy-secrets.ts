import { FlamingoError } from "@flamingo/protocol";
import { secretFieldAad } from "@flamingo/core";
import { LEGACY_KEY_ID, sealWithKey, type DatabaseKeyring } from "./database-keyring.ts";
import type { MetaAccess } from "./database-key-material.ts";
import { connectionAad } from "./page-apis.ts";

/**
 * Moving values sealed before data keys existed under the current data key.
 *
 * `$secret` values (`_secrets`) and OAuth tokens (`_api_connections`) written then carry key id
 * {@link LEGACY_KEY_ID}: a key derived straight from `SECRETS_KEY`, which the organization's key
 * provider never sees. Each is re-sealed under the current data key, so the provider governs it
 * like every other value: in bounded batches from an alarm (a database nobody uses still moves),
 * resuming from a stored cursor, sealing outside any transaction and writing each value back
 * only if it is unchanged (compare-and-swap), after checking that the new value opens to the
 * same plaintext. Once a pass finds none left, a marker says so and nothing checks again.
 */

/** The tables holding legacy-sealed values: each row's key columns and the AAD it was sealed with. */
const LEGACY_SEALED_TABLES = [
  {
    table: "_secrets",
    keyColumns: ["record_path", "field_path"],
    aad: (row: Record<string, string>) => secretFieldAad(row.record_path!, row.field_path!),
  },
  {
    table: "_api_connections",
    keyColumns: ["api_id", "principal"],
    aad: (row: Record<string, string>) => connectionAad(row.api_id!, row.principal!),
  },
] as const;

const META = {
  /** `"1"` once no legacy-sealed value is left. */
  done: "legacy_secrets_resealed",
  /** While re-sealing: where the next batch starts (JSON {@link Cursor}). */
  cursor: "legacy_secrets_cursor",
} as const;

/** The table (index into {@link LEGACY_SEALED_TABLES}) and the last rowid looked at in it. */
interface Cursor {
  table: number;
  after: number;
}

/** Values re-sealed per batch (each is one AES-GCM open and seal). */
const BATCH_ROWS = 100;

type LegacyRow = Record<string, string> & { _rowid: number; iv: string; ct: string };

export class LegacySecrets {
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #keyring: DatabaseKeyring;
  readonly #meta: MetaAccess;

  constructor(deps: { sql: SqlStorage; transactionSync<T>(fn: () => T): T; keyring: DatabaseKeyring; meta: MetaAccess }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#keyring = deps.keyring;
    this.#meta = deps.meta;
  }

  /**
   * Whether legacy-sealed values may be left (to re-seal). Checks the tables only until it finds
   * none; from then on it reads one marker.
   */
  pendingSync(): boolean {
    if (this.#meta.get(META.done) === "1") return false;
    const any = LEGACY_SEALED_TABLES.some(
      ({ table }) => this.#sql.exec(`SELECT 1 FROM ${table} WHERE key_id = ? LIMIT 1`, LEGACY_KEY_ID).toArray().length > 0,
    );
    if (!any) this.markDoneSync();
    return any;
  }

  /** No legacy-sealed value can exist (a new database), or none is left. */
  markDoneSync(): void {
    this.#meta.set(META.done, "1");
    this.#meta.delete(META.cursor);
  }

  /** Look again from the start (e.g. a rollback restored older values). */
  restartSync(): void {
    this.#meta.delete(META.done);
    this.#meta.delete(META.cursor);
  }

  /**
   * Re-seal the next batch under the current data key. Returns `true` once a pass has gone
   * through every table. A value that does not open with the legacy key is left as it is (it
   * never opened, so nothing is lost) and logged.
   */
  async resealBatch(): Promise<boolean> {
    const cursor = this.#cursorSync();
    if (cursor.table >= LEGACY_SEALED_TABLES.length) {
      this.markDoneSync();
      return true;
    }
    const spec = LEGACY_SEALED_TABLES[cursor.table]!;
    const rows = this.#sql
      .exec<LegacyRow>(
        `SELECT rowid AS _rowid, ${spec.keyColumns.join(", ")}, iv, ct FROM ${spec.table}
         WHERE key_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
        LEGACY_KEY_ID,
        cursor.after,
        BATCH_ROWS,
      )
      .toArray();

    // External I/O (the key provider, for the current key) and crypto: outside any transaction.
    const key = await this.#keyring.ensureReady();
    const resealed: Array<{ row: LegacyRow; iv: string; ct: string }> = [];
    for (const row of rows) {
      const aad = spec.aad(row);
      let plaintext: string;
      try {
        plaintext = await this.#keyring.open("secrets", aad, { keyId: LEGACY_KEY_ID, iv: row.iv, ct: row.ct });
      } catch (err) {
        console.error(`A value in ${spec.table} does not open with the legacy key; it is left as it is.`, err);
        continue;
      }
      const sealed = await sealWithKey(key, "secrets", aad, plaintext);
      if ((await this.#keyring.open("secrets", aad, sealed)) !== plaintext) {
        throw new FlamingoError("INTERNAL_ERROR", "A re-sealed value did not open to the same value; it was left as it is.");
      }
      resealed.push({ row, iv: sealed.iv, ct: sealed.ct });
    }

    return this.#transactionSync(() => {
      const where = spec.keyColumns.map((c) => `${c} = ?`).join(" AND ");
      for (const { row, iv, ct } of resealed) {
        // Only if unchanged since it was read: a value written meanwhile is already sealed under the current key.
        this.#sql.exec(
          `UPDATE ${spec.table} SET key_id = ?, iv = ?, ct = ? WHERE ${where} AND key_id = ? AND iv = ? AND ct = ?`,
          key.keyId,
          iv,
          ct,
          ...spec.keyColumns.map((c) => row[c]!),
          LEGACY_KEY_ID,
          row.iv,
          row.ct,
        );
      }
      const next: Cursor = rows.length < BATCH_ROWS ? { table: cursor.table + 1, after: 0 } : { table: cursor.table, after: rows.at(-1)!._rowid };
      if (next.table >= LEGACY_SEALED_TABLES.length) {
        this.markDoneSync();
        return true;
      }
      this.#meta.set(META.cursor, JSON.stringify(next));
      return false;
    });
  }

  #cursorSync(): Cursor {
    const raw = this.#meta.get(META.cursor);
    return raw ? (JSON.parse(raw) as Cursor) : { table: 0, after: 0 };
  }
}
