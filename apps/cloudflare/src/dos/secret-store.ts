import { secretFieldAad } from "@flamingo/core";
import { LEGACY_KEY_ID, type DatabaseKeyring, type SealedValue } from "./database-keyring.ts";

export const SECRET_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _secrets (
    record_path TEXT NOT NULL,
    field_path TEXT NOT NULL,
    key_id TEXT NOT NULL DEFAULT '${LEGACY_KEY_ID}',
    iv TEXT NOT NULL,
    ct TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (record_path, field_path)
  );
`;

/** Columns added after a table first shipped: `[table, column, type]`. Values sealed before have the legacy key. */
export const SECRET_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_secrets", "key_id", `TEXT NOT NULL DEFAULT '${LEGACY_KEY_ID}'`],
];

export interface SealedFieldSecret extends SealedValue {
  fieldPath: string;
}

/**
 * Encrypted `$secret` values of one database, stored outside document data (documents hold
 * only `{ "$secret": true, "hint" }` markers). Values are sealed with the database's data key
 * (`secrets` subkey) and bound to their record and field.
 */
export class SecretStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly keyring: DatabaseKeyring,
  ) {}

  /** Encrypt plaintexts for a record (async: call before the write transaction). */
  async seal(recordPath: string, writes: Array<{ fieldPath: string; plaintext: string }>): Promise<SealedFieldSecret[]> {
    if (writes.length === 0) return [];
    return Promise.all(
      writes.map(async (w) => ({
        fieldPath: w.fieldPath,
        ...(await this.keyring.seal("secrets", secretFieldAad(recordPath, w.fieldPath), w.plaintext)),
      })),
    );
  }

  /** Store sealed values and drop the record's secrets at any field not in `keepFieldPaths`. */
  storeSync(recordPath: string, sealed: SealedFieldSecret[], keepFieldPaths: string[], nowIso: string): void {
    const keep = new Set(keepFieldPaths);
    const stored = this.sql
      .exec<{ field_path: string }>("SELECT field_path FROM _secrets WHERE record_path = ?", recordPath)
      .toArray();
    for (const row of stored) {
      if (!keep.has(row.field_path)) {
        this.sql.exec("DELETE FROM _secrets WHERE record_path = ? AND field_path = ?", recordPath, row.field_path);
      }
    }
    for (const s of sealed) {
      this.sql.exec(
        `INSERT INTO _secrets (record_path, field_path, key_id, iv, ct, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(record_path, field_path) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv, ct = excluded.ct,
           updated_at = excluded.updated_at`,
        recordPath,
        s.fieldPath,
        s.keyId,
        s.iv,
        s.ct,
        nowIso,
      );
    }
  }

  deleteRecordSync(recordPath: string): void {
    this.sql.exec("DELETE FROM _secrets WHERE record_path = ?", recordPath);
  }

  /**
   * The sealed secrets of a record, read at once (synchronously), so a caller decrypting them
   * afterwards cannot mix values from different versions of the record.
   */
  snapshotSync(recordPath: string): Map<string, SealedValue> {
    return new Map(
      this.sql
        .exec<{ field_path: string; key_id: string; iv: string; ct: string }>(
          "SELECT field_path, key_id, iv, ct FROM _secrets WHERE record_path = ?",
          recordPath,
        )
        .toArray()
        .map((r) => [r.field_path, { keyId: r.key_id, iv: r.iv, ct: r.ct }]),
    );
  }

  async decrypt(recordPath: string, fieldPath: string, sealed: SealedValue): Promise<string> {
    return this.keyring.open("secrets", secretFieldAad(recordPath, fieldPath), sealed);
  }
}
